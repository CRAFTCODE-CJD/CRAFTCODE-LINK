using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace CraftCodeLink.DeviceHostApp;

/// <summary>
/// Safety-critical device state machine. Lock discipline:
///   * _gate guards engine/device state only and is NEVER held across a
///     backend call, so the watchdog thread can neutralize an expired device
///     while a slow create/apply/neutralize/destroy for another device is in
///     flight (it used to wait on _gate for seconds while a create ran).
///   * _opGate serializes ProcessFrame requests (stdin loop / tests); the
///     watchdog does not take it.
///   * DeviceRecord.Busy is set under _gate while a backend call for that
///     device is in flight; the watchdog skips busy devices and ProcessFrame
///     operations on the same device cannot overlap because of _opGate.
/// </summary>
internal sealed class HostEngine
{
    public const string HostVersion = "1.0.0";

    private sealed class DeviceRecord
    {
        public string Handle = "";
        public string Token = "";
        public string Type = "";
        public string Profile = "";
        public string IdentityKey = "";
        public string IdentityToken = "";
        public string SessionRef = "";
        public int LogicalSlot;
        public int? XInputIndex;
        public long HostEpoch;
        public long OwnerGeneration;
        public string? LastLeaseId;
        public string? ActiveLeaseId;
        // Every lease accepted in the current ownerGeneration. A single
        // LastLeaseId let an older lease replay after two rotations within one
        // generation (L1 -> neutral -> L2 -> neutral -> L1 was accepted).
        public readonly HashSet<string> UsedLeases = new(StringComparer.Ordinal);
        public string State = "neutral";
        public bool Armed;
        public bool Busy;
        public long LeaseDeadlineMs;
        public long AppliedCount;
        public long NeutralCount;
        public string? LastFault;
    }

    private static readonly long s_stopwatchStartMs = Stopwatch.GetTimestamp();

    private readonly object _gate = new();
    private readonly object _opGate = new();
    private readonly IDeviceBackend _backend;
    private readonly long _leaseMs;
    private readonly Func<long> _now;
    private readonly long _startedAtMs;
    private readonly Dictionary<string, DeviceRecord> _devices = new(StringComparer.Ordinal);
    private readonly Dictionary<int, string> _slots = new();
    private readonly HashSet<int> _pendingSlots = new();
    private readonly HashSet<string> _pendingHandles = new(StringComparer.Ordinal);
    private bool _emergency;
    private bool _closed;
    private string? _lastShutdownReason;
    private long _statsCreated;
    private long _statsDestroyed;
    private long _statsNeutralized;
    private long _statsApplied;
    private long _statsRejected;
    private long _statsWatchdog;
    private long _statsEmergency;
    private long _watchdogCount;
    private long _lastWatchdogAtMs = -1;
    private long _lastWatchdogOverdueMs = -1;

    public HostEngine(
        IDeviceBackend backend,
        long leaseMs = HostLimits.DefaultLeaseMs,
        Func<long>? nowMs = null)
    {
        _backend = backend;
        _leaseMs = Math.Clamp(leaseMs, HostLimits.MinLeaseMs, HostLimits.MaxLeaseMs);
        _now = nowMs ?? DefaultNowMs;
        _startedAtMs = _now();
        _lastWatchdogAtMs = -1;
        _lastWatchdogOverdueMs = -1;
    }

    public long LeaseMs => _leaseMs;
    public string BackendName => _backend.Name;
    public string Mode => _backend.Mode;
    public string BackendStatusCode => _backend.StatusCode;
    public bool HmContextCreated => _backend.HmContextCreated;
    public bool IsClosed { get { lock (_gate) return _closed; } }
    public bool Emergency { get { lock (_gate) return _emergency; } }
    public string? LastShutdownReason { get { lock (_gate) return _lastShutdownReason; } }

    public static long DefaultNowMs()
    {
        long ticks = Stopwatch.GetTimestamp() - s_stopwatchStartMs;
        return ticks <= 0 ? 0 : (long)(ticks * (1000.0 / Stopwatch.Frequency));
    }

    public Dictionary<string, long> StatsSnapshot()
    {
        lock (_gate)
        {
            return new Dictionary<string, long>(StringComparer.Ordinal)
            {
                ["created"] = _statsCreated,
                ["destroyed"] = _statsDestroyed,
                ["neutralized"] = _statsNeutralized,
                ["applied"] = _statsApplied,
                ["rejected"] = _statsRejected,
                ["watchdog"] = _statsWatchdog,
                ["emergency"] = _statsEmergency,
                ["devices"] = _devices.Count,
            };
        }
    }

    private static bool TokenEquals(string a, string b)
    {
        byte[] ba = Encoding.UTF8.GetBytes(a);
        byte[] bb = Encoding.UTF8.GetBytes(b);
        return ba.Length == bb.Length && CryptographicOperations.FixedTimeEquals(ba, bb);
    }

    private static string NewHandle()
    {
        while (true)
        {
            string handle = BackendRandom.NewHandle();
            if (!string.IsNullOrEmpty(handle)) return handle;
        }
    }

    private static bool TryString(IReadOnlyDictionary<string, JsonElement> props, string key, out string value) =>
        HostValidation.TryString(props, key, out value);

    public string ProcessFrame(string frame)
    {
        if (frame == null) frame = "";
        if (Encoding.UTF8.GetByteCount(frame) > HostLimits.MaxFrameBytes)
        {
            lock (_gate) _statsRejected++;
            return HostFormat.Error(null, "FRAME_TOO_LARGE", "FRAME");
        }

        lock (_opGate)
        {
            string? id = null;
            try
            {
                using JsonDocument doc = JsonDocument.Parse(frame, new JsonDocumentOptions { MaxDepth = 8 });
                JsonElement root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                    return Reject(id, "INVALID_ARGUMENT", "FRAME");

                var props = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
                foreach (JsonProperty p in root.EnumerateObject())
                {
                    if (!props.TryAdd(p.Name, p.Value))
                        return Reject(id, "INVALID_ARGUMENT", "FIELD");
                }

                if (!props.TryGetValue("v", out JsonElement vEl) || vEl.ValueKind != JsonValueKind.Number ||
                    !vEl.TryGetInt32(out int version) || version != HostLimits.ProtocolVersion)
                {
                    return Reject(id, "INVALID_ARGUMENT", "VERSION");
                }
                if (!TryString(props, "id", out string rawId) || !HostFormat.IsValidId(rawId))
                    return Reject(id, "INVALID_ARGUMENT", "ID");
                id = rawId;
                if (!TryString(props, "op", out string op) || op.Length == 0 || op.Length > 32)
                    return Reject(id, "INVALID_ARGUMENT", "OP");
                if (!HostOps.IsOp(op))
                    return Reject(id, "UNSUPPORTED", "OP");

                var allowed = new HashSet<string>(HostOps.FieldsOf(op), StringComparer.Ordinal) { "v", "id", "op" };
                foreach (string key in props.Keys)
                    if (!allowed.Contains(key)) return Reject(id, "INVALID_ARGUMENT", "FIELD");

                return Dispatch(id!, op, props);
            }
            catch (JsonException)
            {
                lock (_gate) _statsRejected++;
                return HostFormat.Error(null, "INVALID_ARGUMENT", "FRAME");
            }
            catch (Exception)
            {
                lock (_gate) _statsRejected++;
                return HostFormat.Error(id, "BACKEND_ERROR", "INTERNAL");
            }
        }
    }

    private string Reject(string? id, string code, string detail)
    {
        lock (_gate) _statsRejected++;
        return HostFormat.Error(id, code, detail);
    }

    private string Dispatch(string id, string op, Dictionary<string, JsonElement> props)
    {
        switch (op)
        {
            case "hello": return Hello(id);
            case "healthCheck": return HealthCheck(id);
            case "getInfo": return GetInfo(id);
            case "probe": return Probe(id);
            case "createDevice": return CreateDevice(id, props);
            case "applyInput": return ApplyInput(id, props);
            case "neutralizeInput": return NeutralizeInput(id, props);
            case "destroyDevice": return DestroyDevice(id, props);
            case "emergencyStop": return EmergencyStop(id, props);
            case "getDeviceState": return GetDeviceState(id, props);
            default: return HostFormat.Error(id, "UNSUPPORTED", "OP");
        }
    }

    private string Hello(string id)
    {
        lock (_gate)
        {
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["protocol"] = HostLimits.ProtocolVersion,
                ["host"] = "craftcode-devicehost",
                ["version"] = HostVersion,
                ["mode"] = _backend.Mode,
                ["backend"] = _backend.Name,
                ["leaseMs"] = _leaseMs,
            });
        }
    }

    private int ActiveDeviceCountLocked()
    {
        int count = 0;
        foreach (DeviceRecord d in _devices.Values)
            if (d.State == "active") count++;
        return count;
    }

    private string HealthCheck(string id)
    {
        lock (_gate)
        {
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["healthy"] = !_closed,
                ["mode"] = _backend.Mode,
                ["backend"] = _backend.Name,
                ["status"] = _backend.StatusCode,
                ["activeDevices"] = ActiveDeviceCountLocked(),
                ["emergency"] = _emergency,
                ["hmContextCreated"] = _backend.HmContextCreated,
                ["uptimeMs"] = Math.Max(0, _now() - _startedAtMs),
                ["watchdog"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["leaseMs"] = _leaseMs,
                    ["count"] = _watchdogCount,
                    ["lastAtMs"] = _lastWatchdogAtMs >= 0 ? _lastWatchdogAtMs : null,
                    ["lastOverdueMs"] = _lastWatchdogOverdueMs >= 0 ? _lastWatchdogOverdueMs : null,
                },
            });
        }
    }

    private string GetInfo(string id)
    {
        lock (_gate)
        {
            var occupiedSet = new SortedSet<int>(_backend.PhysicalXInput);
            foreach (DeviceRecord d in _devices.Values)
                if (d.XInputIndex.HasValue) occupiedSet.Add(d.XInputIndex.Value);
            var occupied = new List<int>(occupiedSet);
            var free = new List<int>();
            for (int i = 0; i < _backend.XInputLimit; i++)
                if (!occupiedSet.Contains(i)) free.Add(i);

            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["backend"] = _backend.Name,
                ["version"] = _backend.Version,
                ["mode"] = _backend.Mode,
                ["protocol"] = HostLimits.ProtocolVersion,
                ["profiles"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["gamepad"] = new[] { HostCodes.ProfileByType["gamepad"] },
                    ["keyboard"] = new[] { HostCodes.ProfileByType["keyboard"] },
                    ["mouse"] = new[] { HostCodes.ProfileByType["mouse"] },
                },
                ["capabilities"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["gamepad"] = true,
                    ["keyboard"] = true,
                    ["mouse"] = true,
                },
                ["xinput"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["limit"] = _backend.XInputLimit,
                    ["physical"] = _backend.PhysicalXInput,
                    ["occupied"] = occupied,
                    ["free"] = free,
                },
                ["driverInstalled"] = _backend.DriverInstalled,
                ["status"] = _backend.StatusCode,
                ["signatureStatus"] = _backend.SignatureStatus,
                ["elevated"] = _backend.Elevated,
                ["hmContextCreated"] = _backend.HmContextCreated,
            });
        }
    }

    private string Probe(string id)
    {
        lock (_gate)
        {
            var fields = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["readOnly"] = true,
                ["mode"] = _backend.Mode,
                ["backend"] = _backend.Name,
                ["status"] = _backend.StatusCode,
                ["hmContextCreated"] = false,
                ["allowedProfiles"] = _backend.AllowedProfiles,
            };
            foreach (KeyValuePair<string, object?> kv in _backend.ProbeFields()) fields[kv.Key] = kv.Value;
            return HostFormat.Ok(id, fields);
        }
    }

    private static string BackendFailure(string id, BackendOutcome outcome, string defaultDetail, string? state = null, bool? neutralObserved = null)
    {
        string code = outcome.Code != null && HostCodes.ErrorSet.Contains(outcome.Code) ? outcome.Code : "BACKEND_ERROR";
        string? status = outcome.Status;
        if (status == null && HostCodes.ReadinessSet.Contains(code)) status = code;
        string? reason = outcome.Reason ?? (status != null ? HostCodes.ReasonForStatus(status) : null);
        string detail = outcome.Detail != null && HostFormat.IsValidDetail(outcome.Detail) ? outcome.Detail : defaultDetail;
        return HostFormat.Error(id, code, detail, reason, status, state, neutralObserved);
    }

    private BackendOutcome SafeNeutralize(string handle)
    {
        try { return _backend.Neutralize(handle); }
        catch (Exception) { return BackendOutcome.Fail("BACKEND_ERROR", "NEUTRAL_FAILED", "DEVICE_NEUTRAL_TIMEOUT"); }
    }

    private BackendOutcome SafeDestroy(string handle)
    {
        try { return _backend.Destroy(handle); }
        catch (Exception) { return BackendOutcome.Fail("BACKEND_ERROR", "DESTROY_FAILED", "BACKEND_ERROR"); }
    }

    // Caller holds _gate.
    private bool ApplyNeutralLocked(DeviceRecord d, BackendOutcome neutral)
    {
        d.ActiveLeaseId = null;
        d.Armed = false;
        d.LeaseDeadlineMs = 0;
        if (neutral.Ok)
        {
            d.State = "neutral";
            d.LastFault = null;
            d.NeutralCount++;
            _statsNeutralized++;
            return true;
        }
        d.State = "fault";
        d.LastFault = neutral.Reason ?? "DEVICE_NEUTRAL_TIMEOUT";
        return false;
    }

    private string CreateDevice(string id, Dictionary<string, JsonElement> props)
    {
        if (!TryString(props, "sessionRef", out string sessionRef) || !HostFormat.IsValidId(sessionRef))
            return Reject(id, "INVALID_ARGUMENT", "SESSION_REF");
        if (!HostValidation.TryLong(props, "hostEpoch", 0, HostLimits.MaxEpoch, out long hostEpoch))
            return Reject(id, "INVALID_ARGUMENT", "HOST_EPOCH");
        if (!HostValidation.TryLong(props, "ownerGeneration", 1, HostLimits.MaxEpoch, out long ownerGeneration))
            return Reject(id, "INVALID_ARGUMENT", "OWNER_GENERATION");
        if (!TryString(props, "leaseId", out string leaseId) || !HostFormat.IsValidId(leaseId))
            return Reject(id, "INVALID_ARGUMENT", "LEASE_ID");
        if (!HostValidation.TryLong(props, "logicalSlot", HostLimits.MinSlot, HostLimits.MaxSlot, out long slotLong))
            return Reject(id, "INVALID_ARGUMENT", "LOGICAL_SLOT");
        if (!TryString(props, "type", out string type) || !HostCodes.TypeSet.Contains(type))
            return Reject(id, "INVALID_ARGUMENT", "TYPE");
        if (!TryString(props, "profile", out string profile) ||
            !HostCodes.ProfileSet.Contains(profile) ||
            HostCodes.ProfileByType[type] != profile)
        {
            return Reject(id, "UNSUPPORTED", "PROFILE");
        }
        if (!TryString(props, "identityKey", out string identityKey) || !HostFormat.IsValidIdentityKey(identityKey))
            return Reject(id, "INVALID_ARGUMENT", "IDENTITY_KEY");

        string handle;
        string token;
        int slot = (int)slotLong;
        lock (_gate)
        {
            if (_emergency)
                return Reject(id, "INVALID_STATE", "EMERGENCY_STOP");
            if (_closed)
                return Reject(id, "INVALID_STATE", "CLOSED");
            if (_slots.ContainsKey(slot) || _pendingSlots.Contains(slot) || SlotInUseLocked(slot))
                return Reject(id, "NO_SLOT", "SLOT_OCCUPIED");
            if (type != "gamepad")
            {
                foreach (DeviceRecord existing in _devices.Values)
                    if (existing.Type == type) return Reject(id, "CONFLICT", "SHARED_DEVICE_EXISTS");
            }
            else
            {
                // The real HIDMaestro backend cannot report the assigned XInput
                // index (TD-A15), so enforce the 4-pad capacity here instead of
                // relying on the backend to run out of slots.
                int pads = 0;
                foreach (DeviceRecord existing in _devices.Values)
                    if (existing.Type == "gamepad") pads++;
                if (pads >= HostLimits.XInputLimit) return Reject(id, "NO_SLOT", "XINPUT_LIMIT");
            }
            handle = NewHandle();
            while (_devices.ContainsKey(handle) || _pendingHandles.Contains(handle)) handle = NewHandle();
            token = BackendRandom.NewToken();
            // Reserve slot/handle while the slow backend create runs outside
            // _gate, so the watchdog can keep neutralizing other devices.
            _pendingSlots.Add(slot);
            _pendingHandles.Add(handle);
        }

        BackendOutcome created;
        try { created = _backend.Create(type, profile, identityKey, handle); }
        catch (Exception) { created = BackendOutcome.Fail("BACKEND_ERROR", "CREATE_FAILED", "DEVICE_CREATE_FAILED"); }

        if (!created.Ok)
        {
            lock (_gate) { _pendingSlots.Remove(slot); _pendingHandles.Remove(handle); _statsRejected++; }
            return BackendFailure(id, created, "CREATE_FAILED");
        }
        if (string.IsNullOrEmpty(created.IdentityToken) || !HostFormat.IsValidIdentityToken(created.IdentityToken))
        {
            SafeDestroy(handle);
            lock (_gate) { _pendingSlots.Remove(slot); _pendingHandles.Remove(handle); _statsRejected++; }
            return HostFormat.Error(id, "BACKEND_ERROR", "IDENTITY_TOKEN", "BACKEND_ERROR");
        }

        bool closedDuringCreate = false;
        lock (_gate)
        {
            _pendingSlots.Remove(slot);
            _pendingHandles.Remove(handle);
            if (_closed)
            {
                closedDuringCreate = true;
            }
            else
            {
                var d = new DeviceRecord
                {
                    Handle = handle,
                    Token = token,
                    Type = type,
                    Profile = profile,
                    IdentityKey = identityKey,
                    IdentityToken = created.IdentityToken!,
                    SessionRef = sessionRef,
                    LogicalSlot = slot,
                    XInputIndex = created.XInputIndex,
                    HostEpoch = hostEpoch,
                    OwnerGeneration = ownerGeneration,
                    LastLeaseId = null,
                    ActiveLeaseId = null,
                    State = "neutral",
                    Armed = false,
                    LeaseDeadlineMs = 0,
                };
                _devices[handle] = d;
                _slots[slot] = handle;
                _statsCreated++;
                return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["handle"] = handle,
                    ["token"] = token,
                    ["type"] = type,
                    ["profile"] = profile,
                    ["logicalSlot"] = slot,
                    ["xinputIndex"] = d.XInputIndex,
                    ["state"] = "neutral",
                    ["identityKey"] = identityKey,
                    ["identityToken"] = d.IdentityToken,
                });
            }
        }
        if (closedDuringCreate)
        {
            SafeDestroy(handle);
            lock (_gate) _statsRejected++;
            return HostFormat.Error(id, "INVALID_STATE", "CLOSED");
        }
        return HostFormat.Error(id, "BACKEND_ERROR", "CREATE_FAILED");
    }

    private bool SlotInUseLocked(int slot)
    {
        foreach (DeviceRecord d in _devices.Values)
            if (d.LogicalSlot == slot) return true;
        return false;
    }

    private bool AuthorizeDeviceLocked(
        string id,
        Dictionary<string, JsonElement> props,
        out DeviceRecord? device,
        out string? error)
    {
        device = null;
        error = null;
        if (!TryString(props, "handle", out string handle) || !HostFormat.IsValidHandle(handle))
        {
            error = Reject(id, "INVALID_ARGUMENT", "HANDLE");
            return false;
        }
        if (!TryString(props, "token", out string token) || !HostFormat.IsValidToken(token))
        {
            error = Reject(id, "INVALID_ARGUMENT", "TOKEN");
            return false;
        }
        if (!TryString(props, "sessionRef", out string sessionRef) || !HostFormat.IsValidId(sessionRef))
        {
            error = Reject(id, "INVALID_ARGUMENT", "SESSION_REF");
            return false;
        }
        if (!HostValidation.TryLong(props, "hostEpoch", 0, HostLimits.MaxEpoch, out long hostEpoch))
        {
            error = Reject(id, "INVALID_ARGUMENT", "HOST_EPOCH");
            return false;
        }
        if (!_devices.TryGetValue(handle, out DeviceRecord? found))
        {
            error = Reject(id, "NOT_FOUND", "HANDLE");
            return false;
        }
        if (!TokenEquals(token, found.Token))
        {
            error = Reject(id, "NOT_AUTHORIZED", "TOKEN");
            return false;
        }
        if (!string.Equals(sessionRef, found.SessionRef, StringComparison.Ordinal))
        {
            error = Reject(id, "STALE_SESSION", "SESSION");
            return false;
        }
        if (hostEpoch != found.HostEpoch)
        {
            error = Reject(id, "STALE_EPOCH", "EPOCH");
            return false;
        }
        device = found;
        return true;
    }

    private string ApplyInput(string id, Dictionary<string, JsonElement> props)
    {
        if (!HostValidation.TryLong(props, "ownerGeneration", 1, HostLimits.MaxEpoch, out long ownerGeneration))
            return Reject(id, "INVALID_ARGUMENT", "OWNER_GENERATION");
        if (!TryString(props, "leaseId", out string leaseId) || !HostFormat.IsValidId(leaseId))
            return Reject(id, "INVALID_ARGUMENT", "LEASE_ID");
        if (!TryString(props, "type", out string type) || !HostCodes.TypeSet.Contains(type))
            return Reject(id, "INVALID_ARGUMENT", "TYPE");
        if (!HostValidation.TryLong(props, "logicalSlot", HostLimits.MinSlot, HostLimits.MaxSlot, out long slotLong))
            return Reject(id, "INVALID_ARGUMENT", "LOGICAL_SLOT");
        if (!props.TryGetValue("report", out JsonElement reportEl) || reportEl.ValueKind != JsonValueKind.Object)
            return Reject(id, "INVALID_ARGUMENT", "REPORT");

        string handle;
        NormalizedReport? report;
        bool inlineExpired = false;
        lock (_gate)
        {
            if (!AuthorizeDeviceLocked(id, props, out DeviceRecord? d, out string? authError))
                return authError ?? HostFormat.Error(id, "NOT_AUTHORIZED", "DEVICE");

            if (!string.Equals(type, d!.Type, StringComparison.Ordinal))
                return Reject(id, "INVALID_ARGUMENT", "TYPE");
            if ((int)slotLong != d.LogicalSlot)
                return Reject(id, "INVALID_ARGUMENT", "LOGICAL_SLOT");
            if (_emergency)
                return Reject(id, "INVALID_STATE", "EMERGENCY_STOP");
            if (!HostValidation.TryParseReport(reportEl, d.Type, out report, out string reportDetail))
                return Reject(id, "INVALID_ARGUMENT", reportDetail);
            if (d.State == "fault")
            {
                _statsRejected++;
                return HostFormat.Error(id, "BACKEND_ERROR", "DEVICE_FAULT", d.LastFault ?? "BACKEND_ERROR", state: "fault");
            }
            if (d.Busy)
            {
                // The watchdog (or shutdown) is neutralizing this device right
                // now; a request for another device can never overlap here
                // because ProcessFrame is serialized by _opGate.
                _statsRejected++;
                if (d.State == "active" && d.LeaseDeadlineMs > 0 && _now() >= d.LeaseDeadlineMs)
                    return HostFormat.Error(id, "EXPIRED", "DEVICE_LEASE_EXPIRED", "DEVICE_LEASE_EXPIRED", state: d.State);
                return HostFormat.Error(id, "INVALID_STATE", "DEVICE_BUSY", state: d.State);
            }
            // A16 / residual lease-boundary fix: never apply input on an active
            // device whose lease deadline has already elapsed before CheckWatchdog()
            // runs. Neutralize it inline (outside _gate) and report typed EXPIRED.
            if (d.State == "active" && d.LeaseDeadlineMs > 0 && _now() >= d.LeaseDeadlineMs)
            {
                d.Busy = true;
                handle = d.Handle;
                inlineExpired = true;
            }
            else
            {
                if (d.State == "active")
                {
                    if (ownerGeneration != d.OwnerGeneration ||
                        d.ActiveLeaseId == null ||
                        !string.Equals(leaseId, d.ActiveLeaseId, StringComparison.Ordinal))
                    {
                        _statsRejected++;
                        return HostFormat.Error(id, "STALE_GENERATION", "LEASE");
                    }
                }
                else
                {
                    if (ownerGeneration < d.OwnerGeneration)
                    {
                        _statsRejected++;
                        return HostFormat.Error(id, "STALE_GENERATION", "OWNER_GENERATION");
                    }
                    if (ownerGeneration == d.OwnerGeneration && d.UsedLeases.Contains(leaseId))
                    {
                        _statsRejected++;
                        return HostFormat.Error(id, "STALE_GENERATION", "LEASE_REPLAY");
                    }
                }
                d.Busy = true;
                handle = d.Handle;
            }
        }

        if (inlineExpired)
        {
            BackendOutcome neutral = SafeNeutralize(handle);
            lock (_gate)
            {
                DeviceRecord? d = _devices.TryGetValue(handle, out DeviceRecord? found) ? found : null;
                string state = "neutral";
                if (d != null)
                {
                    ApplyNeutralLocked(d, neutral);
                    d.Busy = false;
                    state = d.State;
                }
                _statsRejected++;
                return HostFormat.Error(id, "EXPIRED", "DEVICE_LEASE_EXPIRED", "DEVICE_LEASE_EXPIRED",
                    state: state, neutralObserved: neutral.Ok);
            }
        }

        BackendOutcome applied;
        try { applied = _backend.Apply(handle, report!); }
        catch (Exception) { applied = BackendOutcome.Fail("BACKEND_ERROR", "APPLY_FAILED", "BACKEND_ERROR"); }

        if (!applied.Ok)
        {
            // Typed input rejection (a key code or value the backend cannot
            // map): not a device fault. Never neutralize, fault or rotate the
            // lease; the device keeps its previous applied state and the
            // caller receives the typed refusal. The watchdog still expires the
            // lease if no valid snapshot follows.
            if (applied.Code == "UNSUPPORTED")
            {
                lock (_gate)
                {
                    _statsRejected++;
                    DeviceRecord? d = _devices.TryGetValue(handle, out DeviceRecord? found) ? found : null;
                    string state = d != null ? d.State : "active";
                    if (d != null) d.Busy = false;
                    return HostFormat.Error(id, "UNSUPPORTED", applied.Detail ?? "KEY_CODE", state: state);
                }
            }
            string fault = applied.Reason ?? "BACKEND_ERROR";
            lock (_gate)
            {
                if (_devices.TryGetValue(handle, out DeviceRecord? d))
                {
                    d.OwnerGeneration = ownerGeneration;
                    d.LastLeaseId = leaseId;
                    d.ActiveLeaseId = null;
                    d.Armed = false;
                    d.LeaseDeadlineMs = 0;
                    d.LastFault = fault;
                }
            }
            BackendOutcome neutral = SafeNeutralize(handle);
            lock (_gate)
            {
                _statsRejected++;
                DeviceRecord? d = _devices.TryGetValue(handle, out DeviceRecord? found) ? found : null;
                if (d == null)
                    return HostFormat.Error(id, "BACKEND_ERROR", applied.Detail ?? "APPLY_FAILED", fault,
                        state: "fault", neutralObserved: neutral.Ok);
                ApplyNeutralLocked(d, neutral);
                d.Busy = false;
                return HostFormat.Error(id, "BACKEND_ERROR", applied.Detail ?? "APPLY_FAILED", fault,
                    state: d.State, neutralObserved: neutral.Ok);
            }
        }

        lock (_gate)
        {
            DeviceRecord? d = _devices.TryGetValue(handle, out DeviceRecord? found) ? found : null;
            if (d == null)
            {
                _statsRejected++;
                return HostFormat.Error(id, "BACKEND_ERROR", "APPLY_FAILED", "BACKEND_ERROR", state: "fault");
            }
            if (ownerGeneration > d.OwnerGeneration) d.UsedLeases.Clear();
            d.OwnerGeneration = ownerGeneration;
            d.LastLeaseId = leaseId;
            d.UsedLeases.Add(leaseId);
            if (d.UsedLeases.Count > 1024) d.UsedLeases.Clear();
            d.ActiveLeaseId = leaseId;
            d.State = "active";
            d.Armed = true;
            d.LastFault = null;
            d.LeaseDeadlineMs = _now() + _leaseMs;
            d.AppliedCount++;
            d.Busy = false;
            _statsApplied++;
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["handle"] = d.Handle,
                ["state"] = "active",
                ["ownerGeneration"] = ownerGeneration,
                ["leaseId"] = leaseId,
                ["appliedCount"] = d.AppliedCount,
                ["xinputIndex"] = d.XInputIndex,
            });
        }
    }

    private string NeutralizeInput(string id, Dictionary<string, JsonElement> props)
    {
        DeviceRecord d;
        bool wasNeutral;
        lock (_gate)
        {
            if (!AuthorizeDeviceLocked(id, props, out DeviceRecord? found, out string? authError))
                return authError ?? HostFormat.Error(id, "NOT_AUTHORIZED", "DEVICE");
            d = found!;
            if (d.Busy) return HostFormat.Error(id, "INVALID_STATE", "DEVICE_BUSY", state: d.State);
            wasNeutral = d.State == "neutral";
            d.Busy = true;
        }
        BackendOutcome neutral = SafeNeutralize(d.Handle);
        lock (_gate)
        {
            d.Busy = false;
            bool ok = ApplyNeutralLocked(d, neutral);
            if (!ok)
            {
                _statsRejected++;
                return HostFormat.Error(id, "BACKEND_ERROR", "NEUTRAL_FAILED", d.LastFault,
                    state: "fault", neutralObserved: false);
            }
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["handle"] = d.Handle,
                ["state"] = "neutral",
                ["neutralized"] = true,
                ["unchanged"] = wasNeutral,
            });
        }
    }

    private string DestroyDevice(string id, Dictionary<string, JsonElement> props)
    {
        DeviceRecord d;
        lock (_gate)
        {
            if (!AuthorizeDeviceLocked(id, props, out DeviceRecord? found, out string? authError))
                return authError ?? HostFormat.Error(id, "NOT_AUTHORIZED", "DEVICE");
            d = found!;
            if (d.Busy) return HostFormat.Error(id, "INVALID_STATE", "DEVICE_BUSY", state: d.State);
            d.Busy = true;
        }
        if (d.State == "active" || d.State == "fault")
        {
            BackendOutcome neutral = SafeNeutralize(d.Handle);
            lock (_gate)
            {
                if (!ApplyNeutralLocked(d, neutral))
                {
                    d.Busy = false;
                    _statsRejected++;
                    return HostFormat.Error(id, "BACKEND_ERROR", "DESTROY_NEUTRAL_FAILED", d.LastFault,
                        state: "fault", neutralObserved: false);
                }
            }
        }

        BackendOutcome destroyed = SafeDestroy(d.Handle);
        lock (_gate)
        {
            d.Busy = false;
            if (!destroyed.Ok)
            {
                d.State = "fault";
                d.LastFault = destroyed.Reason ?? "BACKEND_ERROR";
                _statsRejected++;
                return HostFormat.Error(id, "BACKEND_ERROR", destroyed.Detail ?? "DESTROY_FAILED", d.LastFault,
                    state: "fault", neutralObserved: true);
            }
            _devices.Remove(d.Handle);
            if (_slots.TryGetValue(d.LogicalSlot, out string? owner) && owner == d.Handle)
                _slots.Remove(d.LogicalSlot);
            _statsDestroyed++;
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["handle"] = d.Handle,
                ["destroyed"] = true,
                ["state"] = "Absent",
                ["neutralObserved"] = true,
            });
        }
    }

    private string EmergencyStop(string id, Dictionary<string, JsonElement> props)
    {
        bool clear = false;
        if (props.ContainsKey("clear") && !HostValidation.TryBool(props, "clear", out clear))
            return Reject(id, "INVALID_ARGUMENT", "CLEAR");

        bool wasEmergency;
        var targets = new List<DeviceRecord>();
        lock (_gate)
        {
            wasEmergency = _emergency;
            if (!clear)
            {
                _emergency = true;
                _statsEmergency++;
            }
            foreach (DeviceRecord d in _devices.Values)
            {
                // A fault device means an earlier neutralize failed, so its last
                // applied input may still be held. Every emergency stop retries
                // it (not only clear=true). A device busy in the watchdog is
                // being neutralized right now and is skipped.
                if (d.State != "active" && d.State != "fault") continue;
                if (d.Busy) continue;
                d.Busy = true;
                targets.Add(d);
            }
        }

        var entries = new List<Dictionary<string, object?>>();
        bool observed = true;
        foreach (DeviceRecord d in targets)
        {
            BackendOutcome neutral = SafeNeutralize(d.Handle);
            lock (_gate)
            {
                bool ok = ApplyNeutralLocked(d, neutral);
                if (!ok) observed = false;
                d.Busy = false;
                entries.Add(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["handle"] = d.Handle,
                    ["type"] = d.Type,
                    ["logicalSlot"] = d.LogicalSlot,
                    ["neutralObserved"] = ok,
                });
            }
        }

        lock (_gate)
        {
            if (clear && !observed)
            {
                _statsRejected++;
                return HostFormat.Error(id, "BACKEND_ERROR", "CLEAR_FAILED", "DEVICE_NEUTRAL_TIMEOUT", neutralObserved: false);
            }
            bool cleared = false;
            if (clear)
            {
                cleared = wasEmergency;
                _emergency = false;
            }
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["emergency"] = _emergency,
                ["cleared"] = cleared,
                ["neutralizedCount"] = entries.Count,
                ["neutralObserved"] = observed,
                ["devices"] = entries,
            });
        }
    }

    private string GetDeviceState(string id, Dictionary<string, JsonElement> props)
    {
        lock (_gate)
        {
            if (!AuthorizeDeviceLocked(id, props, out DeviceRecord? d, out string? authError))
                return authError ?? HostFormat.Error(id, "NOT_AUTHORIZED", "DEVICE");
            var view = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["handle"] = d!.Handle,
                ["type"] = d.Type,
                ["profile"] = d.Profile,
                ["logicalSlot"] = d.LogicalSlot,
                ["xinputIndex"] = d.XInputIndex,
                ["state"] = d.State,
                ["identityKey"] = d.IdentityKey,
                ["identityToken"] = d.IdentityToken,
                ["sessionRef"] = d.SessionRef,
                ["hostEpoch"] = d.HostEpoch,
                ["ownerGeneration"] = d.OwnerGeneration,
                ["leaseId"] = d.State == "active" ? d.ActiveLeaseId : null,
                ["armed"] = d.State == "active",
                ["appliedCount"] = d.AppliedCount,
                ["neutralCount"] = d.NeutralCount,
                ["lastFault"] = d.LastFault,
            };
            return HostFormat.Ok(id, new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["handle"] = d.Handle,
                ["device"] = view,
            });
        }
    }

    /// <summary>
    /// Checks device leases against the monotonic clock and neutralizes every
    /// expired active device. Returns watchdog event frames to emit. Safe to
    /// call from the dedicated watchdog thread or directly in tests. Backend
    /// neutralization runs outside _gate, so a slow lifecycle call for another
    /// device no longer delays lease enforcement.
    /// </summary>
    public List<string> CheckWatchdog(long? nowOverride = null)
    {
        var frames = new List<string>();
        long now = nowOverride ?? _now();
        var expired = new List<DeviceRecord>();
        lock (_gate)
        {
            if (_closed) return frames;
            foreach (DeviceRecord d in _devices.Values)
            {
                if (d.State == "active" && !d.Busy && d.LeaseDeadlineMs > 0 && now >= d.LeaseDeadlineMs)
                {
                    d.Busy = true;
                    expired.Add(d);
                }
            }
        }
        if (expired.Count == 0) return frames;

        long earliestDeadline = long.MaxValue;
        bool observedAll = true;
        var entries = new List<Dictionary<string, object?>>();
        foreach (DeviceRecord d in expired)
        {
            long deadline = d.LeaseDeadlineMs;
            BackendOutcome neutral = SafeNeutralize(d.Handle);
            lock (_gate)
            {
                if (deadline < earliestDeadline) earliestDeadline = deadline;
                bool ok = ApplyNeutralLocked(d, neutral);
                if (!ok) observedAll = false;
                d.Busy = false;
                entries.Add(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["handle"] = d.Handle,
                    ["type"] = d.Type,
                    ["logicalSlot"] = d.LogicalSlot,
                    ["neutralObserved"] = ok,
                });
            }
        }
        long overdueMs = Math.Max(0, now - earliestDeadline);
        lock (_gate)
        {
            _watchdogCount++;
            _statsWatchdog++;
            _lastWatchdogAtMs = now;
            _lastWatchdogOverdueMs = overdueMs;
            frames.Add(HostFormat.Event("watchdog", new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["reason"] = "DEVICE_LEASE_EXPIRED",
                ["leaseMs"] = _leaseMs,
                ["atMs"] = now,
                ["overdueMs"] = overdueMs,
                ["neutralObserved"] = observedAll,
                ["devices"] = entries,
            }));
        }
        return frames;
    }

    /// <summary>
    /// EOF / parent-gone / shutdown path: neutralizes all active or faulted
    /// devices immediately and latches the host closed. Does not install or
    /// modify any machine service.
    /// </summary>
    public int Shutdown(string reason)
    {
        var targets = new List<DeviceRecord>();
        lock (_gate)
        {
            if (_closed) return 0;
            _closed = true;
            _emergency = true;
            _lastShutdownReason = reason;
            foreach (DeviceRecord d in _devices.Values)
                if (d.State == "active" || d.State == "fault") targets.Add(d);
        }
        int count = 0;
        foreach (DeviceRecord d in targets)
        {
            BackendOutcome neutral = SafeNeutralize(d.Handle);
            lock (_gate)
            {
                ApplyNeutralLocked(d, neutral);
                d.Busy = false;
                count++;
            }
        }
        return count;
    }

    public void DisposeBackend()
    {
        _backend.Dispose();
    }
}
