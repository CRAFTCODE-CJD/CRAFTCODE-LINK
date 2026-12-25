using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text.Json;
using System.Threading;
using HIDMaestro;

namespace CraftCodeLink.DeviceHostApp;

internal static class SelfTest
{
    private static int s_id;

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static JsonElement Parse(string json)
    {
        using JsonDocument doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    private static string NextId() => "r" + (++s_id);

    private static JsonElement Send(HostEngine engine, string op, Dictionary<string, object?>? fields = null)
    {
        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["v"] = HostLimits.ProtocolVersion,
            ["id"] = NextId(),
            ["op"] = op,
        };
        if (fields != null)
            foreach (KeyValuePair<string, object?> kv in fields) payload[kv.Key] = kv.Value;
        return Parse(engine.ProcessFrame(JsonSerializer.Serialize(payload)));
    }

    private static string S(JsonElement el, string name)
    {
        return el.TryGetProperty(name, out JsonElement p) && p.ValueKind == JsonValueKind.String
            ? p.GetString() ?? ""
            : "";
    }

    private static long L(JsonElement el, string name)
    {
        return el.TryGetProperty(name, out JsonElement p) && p.ValueKind == JsonValueKind.Number
            ? p.GetInt64()
            : -1;
    }

    private static bool B(JsonElement el, string name)
    {
        return el.TryGetProperty(name, out JsonElement p) && p.ValueKind == JsonValueKind.True;
    }

    private static bool Ok(JsonElement el) => B(el, "ok");
    private static string Code(JsonElement el) => S(el, "code");
    private static string Detail(JsonElement el) => S(el, "detail");

    private static JsonElement CreateDevice(
        HostEngine engine,
        string slot,
        string type,
        string profile,
        string identityKey,
        string sessionRef = "sess-1",
        long hostEpoch = 1,
        long ownerGeneration = 1,
        string leaseId = "create-lease")
    {
        return Send(engine, "createDevice", new Dictionary<string, object?>
        {
            ["sessionRef"] = sessionRef,
            ["hostEpoch"] = hostEpoch,
            ["ownerGeneration"] = ownerGeneration,
            ["leaseId"] = leaseId,
            ["logicalSlot"] = int.Parse(slot),
            ["type"] = type,
            ["profile"] = profile,
            ["identityKey"] = identityKey,
        });
    }

    private static Dictionary<string, object?> PadReport(bool pressed = false, double axis = 0.0)
    {
        var buttons = new int[16];
        if (pressed) buttons[0] = 1;
        return new Dictionary<string, object?>
        {
            ["type"] = "gamepad",
            ["buttons"] = buttons,
            ["axes"] = new[] { axis, 0.0, 0.0, 0.0 },
            ["triggers"] = new[] { 0.0, 0.0 },
        };
    }

    private static Dictionary<string, object?> KeyboardReport(string[] keys, int modifiers = 0) => new()
    {
        ["type"] = "keyboard",
        ["keys"] = keys,
        ["modifiers"] = modifiers,
    };

    private static Dictionary<string, object?> MouseReport(int buttons = 0, int dx = 0, int dy = 0, int wheel = 0) => new()
    {
        ["type"] = "mouse",
        ["buttons"] = buttons,
        ["dx"] = dx,
        ["dy"] = dy,
        ["wheel"] = wheel,
    };

    private static JsonElement Apply(
        HostEngine engine,
        string handle,
        string token,
        string type,
        int slot,
        Dictionary<string, object?> report,
        long ownerGeneration = 1,
        string leaseId = "lease-1",
        string sessionRef = "sess-1",
        long hostEpoch = 1)
    {
        return Send(engine, "applyInput", new Dictionary<string, object?>
        {
            ["handle"] = handle,
            ["token"] = token,
            ["sessionRef"] = sessionRef,
            ["hostEpoch"] = hostEpoch,
            ["ownerGeneration"] = ownerGeneration,
            ["leaseId"] = leaseId,
            ["type"] = type,
            ["logicalSlot"] = slot,
            ["report"] = report,
        });
    }

    private static JsonElement State(HostEngine engine, string handle, string token, string sessionRef = "sess-1", long hostEpoch = 1)
    {
        return Send(engine, "getDeviceState", new Dictionary<string, object?>
        {
            ["handle"] = handle,
            ["token"] = token,
            ["sessionRef"] = sessionRef,
            ["hostEpoch"] = hostEpoch,
        });
    }

    private static JsonElement Neutralize(HostEngine engine, string handle, string token, string sessionRef = "sess-1", long hostEpoch = 1)
    {
        return Send(engine, "neutralizeInput", new Dictionary<string, object?>
        {
            ["handle"] = handle,
            ["token"] = token,
            ["sessionRef"] = sessionRef,
            ["hostEpoch"] = hostEpoch,
        });
    }

    private static JsonElement Destroy(HostEngine engine, string handle, string token, string sessionRef = "sess-1", long hostEpoch = 1)
    {
        return Send(engine, "destroyDevice", new Dictionary<string, object?>
        {
            ["handle"] = handle,
            ["token"] = token,
            ["sessionRef"] = sessionRef,
            ["hostEpoch"] = hostEpoch,
        });
    }

    private static string StateOf(JsonElement stateReply)
    {
        return stateReply.TryGetProperty("device", out JsonElement device) ? S(device, "state") : "";
    }

    public static int RunAll()
    {
        var results = new List<(string Name, bool Ok, string Detail)>();
        void Run(string name, Action body)
        {
            try
            {
                body();
                results.Add((name, true, ""));
                Console.WriteLine("PASS " + name);
            }
            catch (Exception ex)
            {
                results.Add((name, false, ex.Message));
                Console.WriteLine("FAIL " + name + ": " + ex.Message);
            }
        }

        Run("protocol_and_info", ProtocolAndInfo);
        Run("frame_validation", FrameValidation);
        Run("lifecycle_identity", LifecycleIdentity);
        Run("fencing_token_session", FencingTokenSession);
        Run("report_validation", ReportValidation);
        Run("slots_profiles_capacity", SlotsProfilesCapacity);
        Run("watchdog_manual_clock", WatchdogManualClock);
        Run("apply_after_lease_deadline_expired", ApplyAfterLeaseDeadlineExpired);
        Run("watchdog_real_timer_bounded", WatchdogRealTimerBounded);
        Run("emergency_and_shutdown", EmergencyAndShutdown);
        Run("backend_faults_typed", BackendFaultsTyped);
        Run("real_backend_gate_without_context", RealBackendGateWithoutContext);
        Run("not_elevated_contract", NotElevatedContract);
        Run("real_identity_token_format", RealIdentityTokenFormat);
        Run("keyboard_code_map_and_unsupported_reject", KeyboardCodeMapAndUnsupportedReject);
        Run("lease_replay_across_rotations_and_emergency_fault_retry", LeaseReplayAcrossRotationsAndEmergencyFaultRetry);
        Run("watchdog_not_blocked_by_slow_create", WatchdogNotBlockedBySlowCreate);

        int passed = 0, failed = 0;
        foreach ((string _, bool ok, string _) in results)
        {
            if (ok) passed++;
            else failed++;
        }
        Console.WriteLine($"SUMMARY passed={passed} failed={failed} total={results.Count}");
        return failed == 0 ? 0 : 1;
    }

    private static void ProtocolAndInfo()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement hello = Send(engine, "hello");
            Check(Ok(hello), "hello.ok");
            Check(L(hello, "protocol") == 1, "hello.protocol");
            Check(S(hello, "host") == "craftcode-devicehost", "hello.host");
            Check(S(hello, "mode") == "mock", "hello.mode");
            Check(S(hello, "backend") == "mock", "hello.backend");
            Check(L(hello, "leaseMs") == 400, "hello.leaseMs");

            JsonElement health = Send(engine, "healthCheck");
            Check(Ok(health) && B(health, "healthy"), "health.ok");
            Check(S(health, "status") == "READY", "health.status");
            Check(S(health, "mode") == "mock", "health.mode");
            Check(L(health, "activeDevices") == 0, "health.activeDevices");
            Check(!B(health, "emergency"), "health.emergency");
            Check(!B(health, "hmContextCreated"), "health.hmContextCreated");
            Check(health.GetProperty("watchdog").GetProperty("leaseMs").GetInt64() == 400, "health.watchdog.leaseMs");

            JsonElement info = Send(engine, "getInfo");
            Check(Ok(info), "info.ok");
            Check(S(info, "backend") == "mock" && S(info, "mode") == "mock", "info.backend");
            Check(info.GetProperty("profiles").GetProperty("gamepad")[0].GetString() == "xbox-360-wired", "info.profile.pad");
            Check(info.GetProperty("profiles").GetProperty("keyboard")[0].GetString() == "keychron-q6", "info.profile.kb");
            Check(info.GetProperty("profiles").GetProperty("mouse")[0].GetString() == "logitech-g502-hero", "info.profile.mouse");
            Check(info.GetProperty("xinput").GetProperty("limit").GetInt32() == 4, "info.xinput.limit");
            Check(info.GetProperty("xinput").GetProperty("physical").GetArrayLength() == 1, "info.xinput.physical");
            Check(info.GetProperty("xinput").GetProperty("free").GetArrayLength() == 3, "info.xinput.free");
            Check(info.GetProperty("capabilities").GetProperty("gamepad").GetBoolean(), "info.cap.pad");

            JsonElement probe = Send(engine, "probe");
            Check(Ok(probe) && B(probe, "readOnly"), "probe.readOnly");
            Check(S(probe, "status") == "READY", "probe.status");
            Check(!B(probe, "hmProbeRun"), "probe.hmProbeRun");
            Check(!B(probe, "hmContextCreated"), "probe.hmContextCreated");
            Check(probe.GetProperty("allowedProfiles").GetArrayLength() == 3, "probe.allowedProfiles");
            Check(probe.GetProperty("sdkVersion").ValueKind == JsonValueKind.Null, "probe.sdkVersion");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void FrameValidation()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement unknownOp = Parse(engine.ProcessFrame("{\"v\":1,\"id\":\"r1\",\"op\":\"exec\"}"));
            Check(!Ok(unknownOp) && Code(unknownOp) == "UNSUPPORTED" && Detail(unknownOp) == "OP", "unknown op");

            JsonElement badVersion = Parse(engine.ProcessFrame("{\"v\":2,\"id\":\"r2\",\"op\":\"hello\"}"));
            Check(!Ok(badVersion) && Code(badVersion) == "INVALID_ARGUMENT" && Detail(badVersion) == "VERSION", "bad version");

            JsonElement malformed = Parse(engine.ProcessFrame("{not json"));
            Check(!Ok(malformed) && Code(malformed) == "INVALID_ARGUMENT" && Detail(malformed) == "FRAME", "malformed");
            Check(malformed.GetProperty("id").ValueKind == JsonValueKind.Null, "malformed.id.null");

            JsonElement unknownField = Parse(engine.ProcessFrame(
                "{\"v\":1,\"id\":\"r3\",\"op\":\"createDevice\",\"command\":\"calc\"," +
                "\"sessionRef\":\"sess-1\",\"hostEpoch\":1,\"ownerGeneration\":1,\"leaseId\":\"l1\"," +
                "\"logicalSlot\":1,\"type\":\"gamepad\",\"profile\":\"xbox-360-wired\",\"identityKey\":\"id-1\"}"));
            Check(!Ok(unknownField) && Code(unknownField) == "INVALID_ARGUMENT" && Detail(unknownField) == "FIELD", "unknown field");

            string oversize = "{\"v\":1,\"id\":\"r4\",\"op\":\"hello\",\"x\":\"" + new string('a', 8200) + "\"}";
            JsonElement tooLarge = Parse(engine.ProcessFrame(oversize));
            Check(!Ok(tooLarge) && Code(tooLarge) == "FRAME_TOO_LARGE", "oversize frame");

            JsonElement missing = Parse(engine.ProcessFrame(
                "{\"v\":1,\"id\":\"r5\",\"op\":\"createDevice\",\"sessionRef\":\"sess-1\",\"hostEpoch\":1," +
                "\"ownerGeneration\":1,\"leaseId\":\"l1\",\"logicalSlot\":1,\"type\":\"gamepad\"," +
                "\"profile\":\"xbox-360-wired\"}"));
            Check(!Ok(missing) && Code(missing) == "INVALID_ARGUMENT" && Detail(missing) == "IDENTITY_KEY", "missing field");

            JsonElement info = Send(engine, "getInfo");
            Check(info.GetProperty("xinput").GetProperty("occupied").GetArrayLength() == 1, "no device created");
            Check(engine.StatsSnapshot()["created"] == 0, "created=0");
            Check(engine.StatsSnapshot()["rejected"] >= 5, "rejected count");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void LifecycleIdentity()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement created = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "link-id-1", leaseId: "create-1");
            Check(Ok(created), "create.ok");
            string handle = S(created, "handle");
            string token = S(created, "token");
            string identityToken = S(created, "identityToken");
            Check(handle.StartsWith("vh-") && token.StartsWith("vt-") && identityToken.StartsWith("vi-"), "token formats");
            Check(L(created, "xinputIndex") == 1, "xinput 1");
            Check(S(created, "state") == "neutral", "created neutral");

            JsonElement st0 = State(engine, handle, token);
            Check(Ok(st0) && StateOf(st0) == "neutral", "state neutral");
            Check(!st0.GetProperty("device").GetProperty("armed").GetBoolean(), "not armed");

            JsonElement applied = Apply(engine, handle, token, "gamepad", 1, PadReport(true, 0.25), ownerGeneration: 1, leaseId: "lease-1");
            Check(Ok(applied) && S(applied, "state") == "active" && L(applied, "appliedCount") == 1, "apply ok");

            JsonElement st1 = State(engine, handle, token);
            Check(StateOf(st1) == "active" && S(st1.GetProperty("device"), "leaseId") == "lease-1", "active state");
            Check(st1.GetProperty("device").GetProperty("armed").GetBoolean(), "armed");
            Check(L(st1.GetProperty("device"), "appliedCount") == 1, "applied count");

            JsonElement neutral = Neutralize(engine, handle, token);
            Check(Ok(neutral) && S(neutral, "state") == "neutral" && B(neutral, "neutralized") && !B(neutral, "unchanged"), "neutralize");

            JsonElement st2 = State(engine, handle, token);
            Check(StateOf(st2) == "neutral", "state neutral after neutralize");
            Check(st2.GetProperty("device").GetProperty("leaseId").ValueKind == JsonValueKind.Null, "leaseId cleared");
            Check(S(st2.GetProperty("device"), "identityToken") == identityToken, "identity token preserved");
            Check(S(st2.GetProperty("device"), "handle") == handle, "handle preserved");

            JsonElement replay = Apply(engine, handle, token, "gamepad", 1, PadReport(true, 0.25), ownerGeneration: 1, leaseId: "lease-1");
            Check(!Ok(replay) && Code(replay) == "STALE_GENERATION" && Detail(replay) == "LEASE_REPLAY", "lease replay rejected");

            JsonElement reapply = Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.5), ownerGeneration: 1, leaseId: "lease-2");
            Check(Ok(reapply) && L(reapply, "appliedCount") == 2, "reapply new lease");

            JsonElement stale = Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.0), ownerGeneration: 1, leaseId: "lease-1");
            Check(!Ok(stale) && Code(stale) == "STALE_GENERATION", "stale lease while active");

            Check(Ok(Neutralize(engine, handle, token)), "neutralize 2");
            JsonElement regrant = Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.1), ownerGeneration: 2, leaseId: "lease-3");
            Check(Ok(regrant) && L(regrant, "appliedCount") == 3, "regrant new generation");

            JsonElement destroyed = Destroy(engine, handle, token);
            Check(Ok(destroyed) && B(destroyed, "destroyed") && S(destroyed, "state") == "Absent" && B(destroyed, "neutralObserved"), "destroy");
            JsonElement gone = State(engine, handle, token);
            Check(!Ok(gone) && Code(gone) == "NOT_FOUND", "destroyed not found");
            JsonElement destroyAgain = Destroy(engine, handle, token);
            Check(!Ok(destroyAgain) && Code(destroyAgain) == "NOT_FOUND", "destroy idempotent refusal");

            JsonElement recreated = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "link-id-1", leaseId: "create-2");
            Check(Ok(recreated), "recreate ok");
            Check(S(recreated, "handle") != handle, "new handle");
            Check(S(recreated, "token") != token, "new token");
            Check(S(recreated, "identityToken") == identityToken, "identity token reused");
            Check(L(recreated, "xinputIndex") == 1, "freed xinput reused");
            var stats = engine.StatsSnapshot();
            Check(stats["created"] == 2 && stats["destroyed"] == 1, "stats lifecycle");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void FencingTokenSession()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement created = CreateDevice(engine, "2", "keyboard", "keychron-q6", "kb-id-1");
            Check(Ok(created), "create keyboard");
            string handle = S(created, "handle");
            string token = S(created, "token");
            JsonElement applied = Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyA" }), ownerGeneration: 2, leaseId: "lease-a");
            Check(Ok(applied), "apply keyboard");

            string wrongToken = "vt-" + new string('0', 64);
            Check(wrongToken != token, "wrong token differs");
            JsonElement badToken = Apply(engine, handle, wrongToken, "keyboard", 2, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 2, leaseId: "lease-a");
            Check(!Ok(badToken) && Code(badToken) == "NOT_AUTHORIZED" && Detail(badToken) == "TOKEN", "wrong token");

            JsonElement badSession = Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 2, leaseId: "lease-a", sessionRef: "sess-2");
            Check(!Ok(badSession) && Code(badSession) == "STALE_SESSION", "session fence");

            JsonElement badEpoch = Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 2, leaseId: "lease-a", hostEpoch: 2);
            Check(!Ok(badEpoch) && Code(badEpoch) == "STALE_EPOCH", "epoch fence");

            JsonElement badType = Apply(engine, handle, token, "gamepad", 2, PadReport(), ownerGeneration: 2, leaseId: "lease-a");
            Check(!Ok(badType) && Code(badType) == "INVALID_ARGUMENT" && Detail(badType) == "TYPE", "type binding");

            JsonElement badSlot = Apply(engine, handle, token, "keyboard", 3, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 2, leaseId: "lease-a");
            Check(!Ok(badSlot) && Code(badSlot) == "INVALID_ARGUMENT" && Detail(badSlot) == "LOGICAL_SLOT", "slot binding");

            JsonElement badActiveLease = Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 2, leaseId: "lease-other");
            Check(!Ok(badActiveLease) && Code(badActiveLease) == "STALE_GENERATION" && Detail(badActiveLease) == "LEASE", "active lease fence");

            JsonElement badGen = Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 1, leaseId: "lease-a");
            Check(!Ok(badGen) && Code(badGen) == "STALE_GENERATION", "older generation while active");

            Check(Ok(Neutralize(engine, handle, token)), "neutralize");
            JsonElement older = Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyB" }), ownerGeneration: 1, leaseId: "lease-old");
            Check(!Ok(older) && Code(older) == "STALE_GENERATION" && Detail(older) == "OWNER_GENERATION", "older owner generation");

            JsonElement badHandle = Parse(engine.ProcessFrame(
                "{\"v\":1,\"id\":\"h1\",\"op\":\"getDeviceState\",\"handle\":\"bad\",\"token\":\"" + token +
                "\",\"sessionRef\":\"sess-1\",\"hostEpoch\":1}"));
            Check(!Ok(badHandle) && Code(badHandle) == "INVALID_ARGUMENT" && Detail(badHandle) == "HANDLE", "handle format");

            string unknownHandle = "vh-" + new string('1', 32);
            JsonElement unknown = State(engine, unknownHandle, token);
            Check(!Ok(unknown) && Code(unknown) == "NOT_FOUND" && Detail(unknown) == "HANDLE", "unknown handle");
            Check(Ok(Apply(engine, handle, token, "keyboard", 2, KeyboardReport(new[] { "KeyC" }), ownerGeneration: 2, leaseId: "lease-c")), "valid apply after rejects");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void ReportValidation()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement pad = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "pad-1");
            JsonElement kb = CreateDevice(engine, "2", "keyboard", "keychron-q6", "kb-1");
            JsonElement mouse = CreateDevice(engine, "3", "mouse", "logitech-g502-hero", "mouse-1");
            Check(Ok(pad) && Ok(kb) && Ok(mouse), "create all");
            string ph = S(pad, "handle"), pt = S(pad, "token");
            string kh = S(kb, "handle"), kt = S(kb, "token");
            string mh = S(mouse, "handle"), mt = S(mouse, "token");

            int ExpectReportError(string handle, string token, string type, int slot, Dictionary<string, object?> report, string detail)
            {
                JsonElement r = Apply(engine, handle, token, type, slot, report);
                Check(!Ok(r) && Code(r) == "INVALID_ARGUMENT" && Detail(r) == detail,
                    $"{type} expected {detail}, got {Code(r)}/{Detail(r)}");
                JsonElement st = State(engine, handle, token);
                Check(StateOf(st) == "neutral", $"{type} stays neutral after rejected report");
                return 1;
            }

            var badButtons = PadReport();
            badButtons["buttons"] = new int[15];
            ExpectReportError(ph, pt, "gamepad", 1, badButtons, "REPORT_BUTTONS");
            var badButtonValue = PadReport();
            badButtonValue["buttons"] = new[] { 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
            ExpectReportError(ph, pt, "gamepad", 1, badButtonValue, "REPORT_BUTTONS");
            var badAxes = PadReport();
            badAxes["axes"] = new[] { 1.5, 0.0, 0.0, 0.0 };
            ExpectReportError(ph, pt, "gamepad", 1, badAxes, "REPORT_AXES");
            var badTriggers = PadReport();
            badTriggers["triggers"] = new[] { -0.1, 0.0 };
            ExpectReportError(ph, pt, "gamepad", 1, badTriggers, "REPORT_TRIGGERS");
            var extraReport = PadReport();
            extraReport["rawReport"] = "00ff";
            ExpectReportError(ph, pt, "gamepad", 1, extraReport, "REPORT_FIELD");
            ExpectReportError(ph, pt, "gamepad", 1, KeyboardReport(new[] { "KeyA" }), "REPORT_TYPE");

            ExpectReportError(kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG" }), "REPORT_KEYS");
            ExpectReportError(kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA", "KeyA" }), "REPORT_KEYS");
            ExpectReportError(kh, kt, "keyboard", 2, KeyboardReport(new[] { "Key A" }), "REPORT_KEYS");
            ExpectReportError(kh, kt, "keyboard", 2, KeyboardReport(new[] { "F9" }, 0x01 | 0x02), "RESERVED_HOTKEY");
            ExpectReportError(kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA" }, 256), "REPORT_MODIFIERS");

            ExpectReportError(mh, mt, "mouse", 3, MouseReport(buttons: 32), "REPORT_MOUSE_BUTTONS");
            ExpectReportError(mh, mt, "mouse", 3, MouseReport(dx: 32768), "REPORT_MOUSE_DELTA");
            ExpectReportError(mh, mt, "mouse", 3, MouseReport(wheel: 128), "REPORT_MOUSE_WHEEL");

            // Oversized report object (>1024 bytes raw JSON).
            string padded = new string(' ', 1100);
            string raw = "{\"v\":1,\"id\":\"big\",\"op\":\"applyInput\",\"handle\":\"" + ph + "\",\"token\":\"" + pt +
                "\",\"sessionRef\":\"sess-1\",\"hostEpoch\":1,\"ownerGeneration\":1,\"leaseId\":\"l1\"," +
                "\"type\":\"gamepad\",\"logicalSlot\":1,\"report\":{" + padded +
                "\"type\":\"gamepad\",\"buttons\":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]," +
                "\"axes\":[0,0,0,0],\"triggers\":[0,0]}}";
            JsonElement size = Parse(engine.ProcessFrame(raw));
            Check(!Ok(size) && Code(size) == "INVALID_ARGUMENT" && Detail(size) == "REPORT_SIZE", "report size");
            Check(StateOf(State(engine, ph, pt)) == "neutral", "pad neutral after size");

            Check(Ok(Apply(engine, ph, pt, "gamepad", 1, PadReport(true, 0.25), leaseId: "pad-lease")), "valid pad");
            Check(Ok(Apply(engine, kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA", "F9" }))), "valid kb");
            Check(Ok(Apply(engine, mh, mt, "mouse", 3, MouseReport(3, -25, 25, 1), leaseId: "mouse-lease")), "valid mouse");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void SlotsProfilesCapacity()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement alt = CreateDevice(engine, "1", "gamepad", "xbox-360-alt", "p-alt");
            Check(!Ok(alt) && Code(alt) == "UNSUPPORTED" && Detail(alt) == "PROFILE", "profile allowlist");
            JsonElement mismatch = CreateDevice(engine, "1", "keyboard", "xbox-360-wired", "p-mismatch");
            Check(!Ok(mismatch) && Code(mismatch) == "UNSUPPORTED", "profile/type mismatch");
            JsonElement badSlot0 = CreateDevice(engine, "0", "gamepad", "xbox-360-wired", "p-slot0");
            Check(!Ok(badSlot0) && Code(badSlot0) == "INVALID_ARGUMENT" && Detail(badSlot0) == "LOGICAL_SLOT", "slot 0");
            JsonElement badSlot9 = CreateDevice(engine, "9", "gamepad", "xbox-360-wired", "p-slot9");
            Check(!Ok(badSlot9) && Code(badSlot9) == "INVALID_ARGUMENT" && Detail(badSlot9) == "LOGICAL_SLOT", "slot 9");
            JsonElement badType = CreateDevice(engine, "1", "pad", "xbox-360-wired", "p-type");
            Check(!Ok(badType) && Code(badType) == "INVALID_ARGUMENT" && Detail(badType) == "TYPE", "bad type");

            JsonElement p1 = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "pad-1");
            JsonElement p2 = CreateDevice(engine, "2", "gamepad", "xbox-360-wired", "pad-2");
            JsonElement p3 = CreateDevice(engine, "3", "gamepad", "xbox-360-wired", "pad-3");
            Check(Ok(p1) && L(p1, "xinputIndex") == 1, "pad1 idx1");
            Check(Ok(p2) && L(p2, "xinputIndex") == 2, "pad2 idx2");
            Check(Ok(p3) && L(p3, "xinputIndex") == 3, "pad3 idx3");

            JsonElement p4 = CreateDevice(engine, "4", "gamepad", "xbox-360-wired", "pad-4");
            Check(!Ok(p4) && Code(p4) == "NO_SLOT" && Detail(p4) == "NO_XINPUT_SLOT", "capacity ceiling");

            JsonElement slotBusy = CreateDevice(engine, "1", "keyboard", "keychron-q6", "kb-slot1");
            Check(!Ok(slotBusy) && Code(slotBusy) == "NO_SLOT" && Detail(slotBusy) == "SLOT_OCCUPIED", "slot occupied");

            JsonElement kb = CreateDevice(engine, "5", "keyboard", "keychron-q6", "kb-1");
            Check(Ok(kb) && kb.GetProperty("xinputIndex").ValueKind == JsonValueKind.Null, "keyboard no xinput");
            JsonElement kb2 = CreateDevice(engine, "6", "keyboard", "keychron-q6", "kb-2");
            Check(!Ok(kb2) && Code(kb2) == "CONFLICT" && Detail(kb2) == "SHARED_DEVICE_EXISTS", "shared keyboard");
            JsonElement mouse = CreateDevice(engine, "6", "mouse", "logitech-g502-hero", "mouse-1");
            Check(Ok(mouse), "mouse shared separate");
            JsonElement mouse2 = CreateDevice(engine, "7", "mouse", "logitech-g502-hero", "mouse-2");
            Check(!Ok(mouse2) && Code(mouse2) == "CONFLICT", "shared mouse");

            JsonElement info = Send(engine, "getInfo");
            Check(info.GetProperty("xinput").GetProperty("occupied").GetArrayLength() == 4, "4 occupied");
            Check(info.GetProperty("xinput").GetProperty("free").GetArrayLength() == 0, "0 free");

            Check(Ok(Destroy(engine, S(p2, "handle"), S(p2, "token"))), "destroy pad2");
            JsonElement info2 = Send(engine, "getInfo");
            Check(info2.GetProperty("xinput").GetProperty("free").GetArrayLength() == 1, "one free after destroy");
            JsonElement p4b = CreateDevice(engine, "4", "gamepad", "xbox-360-wired", "pad-4");
            Check(Ok(p4b) && L(p4b, "xinputIndex") == 2, "reuses freed index 2");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void WatchdogManualClock()
    {
        long t = 1000;
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, 400, () => t);
        try
        {
            JsonElement created = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "wd-1");
            string handle = S(created, "handle"), token = S(created, "token");
            Check(Ok(Apply(engine, handle, token, "gamepad", 1, PadReport(true, 0.0), leaseId: "lease-a")), "apply");
            Check(engine.CheckWatchdog().Count == 0, "no watchdog before deadline");
            t = 1399;
            Check(engine.CheckWatchdog().Count == 0, "no watchdog at deadline-1");
            Check(StateOf(State(engine, handle, token)) == "active", "still active at deadline-1");
            t = 1400;
            List<string> events = engine.CheckWatchdog();
            Check(events.Count == 1, "watchdog event count");
            JsonElement ev = Parse(events[0]);
            Check(S(ev, "event") == "watchdog", "event name");
            JsonElement data = ev.GetProperty("data");
            Check(S(data, "reason") == "DEVICE_LEASE_EXPIRED", "watchdog reason");
            Check(L(data, "leaseMs") == 400 && L(data, "atMs") == 1400 && L(data, "overdueMs") == 0, "watchdog timing");
            Check(B(data, "neutralObserved"), "watchdog neutralObserved");
            Check(data.GetProperty("devices").GetArrayLength() == 1, "watchdog device entry");
            Check(S(data.GetProperty("devices")[0], "handle") == handle, "watchdog handle");
            Check(StateOf(State(engine, handle, token)) == "neutral", "state neutral after watchdog");
            Check(engine.CheckWatchdog().Count == 0, "no duplicate watchdog");

            JsonElement replay = Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.0), leaseId: "lease-a");
            Check(!Ok(replay) && Code(replay) == "STALE_GENERATION", "replay after watchdog neutral");
            Check(Ok(Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.0), leaseId: "lease-b")), "new lease after watchdog");
            JsonElement health = Send(engine, "healthCheck");
            Check(health.GetProperty("watchdog").GetProperty("count").GetInt64() == 1, "watchdog count");
            Check(health.GetProperty("watchdog").GetProperty("lastAtMs").GetInt64() == 1400, "watchdog lastAtMs");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void ApplyAfterLeaseDeadlineExpired()
    {
        long t = 1000;
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, 400, () => t);
        try
        {
            JsonElement created = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "wd-exp-1");
            string handle = S(created, "handle"), token = S(created, "token");
            Check(Ok(Apply(engine, handle, token, "gamepad", 1, PadReport(true, 0.5), leaseId: "lease-exp-a")), "initial apply");
            Check(L(State(engine, handle, token).GetProperty("device"), "appliedCount") == 1, "appliedCount=1");

            // At deadline - 1 the active lease is still valid and extends cleanly.
            t = 1399;
            Check(Ok(Apply(engine, handle, token, "gamepad", 1, PadReport(true, 0.75), leaseId: "lease-exp-a")), "apply at deadline-1");
            Check(L(State(engine, handle, token).GetProperty("device"), "appliedCount") == 2, "appliedCount=2");

            // At exact deadline (1799), with NO prior CheckWatchdog() sweep,
            // ApplyInputLocked must neutralize and reject with EXPIRED without applying.
            t = 1799;
            JsonElement late = Apply(engine, handle, token, "gamepad", 1, PadReport(true, 1.0), leaseId: "lease-exp-a");
            Check(!Ok(late), "late apply rejected");
            Check(Code(late) == "EXPIRED", "late apply code EXPIRED");
            Check(Detail(late) == "DEVICE_LEASE_EXPIRED", "late apply detail");
            Check(S(late, "reason") == "DEVICE_LEASE_EXPIRED", "late apply reason");
            Check(S(late, "state") == "neutral", "late apply state neutral");
            Check(B(late, "neutralObserved"), "late apply neutralObserved");

            JsonElement st = State(engine, handle, token).GetProperty("device");
            Check(S(st, "state") == "neutral", "device state neutral after expired apply");
            Check(!B(st, "armed"), "device disarmed after expired apply");
            Check(L(st, "appliedCount") == 2, "expired apply did not increment appliedCount");
            Check(L(st, "neutralCount") == 1, "expired apply neutralized once");
            Check(engine.CheckWatchdog().Count == 0, "no duplicate watchdog event after inline expiry");

            JsonElement replay = Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.0), leaseId: "lease-exp-a");
            Check(!Ok(replay) && Code(replay) == "STALE_GENERATION", "replay expired lease rejected");

            // A fresh lease re-arms and applies cleanly.
            Check(Ok(Apply(engine, handle, token, "gamepad", 1, PadReport(false, 0.0), leaseId: "lease-exp-b")), "fresh lease after expiry");
            Check(L(State(engine, handle, token).GetProperty("device"), "appliedCount") == 3, "appliedCount=3 after fresh lease");

            // Verify a different lease arriving on an already-expired active device
            // also expires first (matches JS mock A16 contract).
            t = 2500;
            JsonElement lateOther = Apply(engine, handle, token, "gamepad", 1, PadReport(true, 0.2), leaseId: "lease-exp-c");
            Check(!Ok(lateOther) && Code(lateOther) == "EXPIRED" && S(lateOther, "state") == "neutral", "other lease on expired active device returns EXPIRED");
            Check(L(State(engine, handle, token).GetProperty("device"), "appliedCount") == 3, "expired other lease did not apply");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void WatchdogRealTimerBounded()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, 120);
        var events = new List<string>();
        var stop = new ManualResetEventSlim(false);
        var thread = new Thread(() =>
        {
            while (!stop.Wait(10))
            {
                List<string> fired = engine.CheckWatchdog();
                if (fired.Count > 0)
                {
                    lock (events) events.AddRange(fired);
                }
            }
        })
        { IsBackground = true };
        try
        {
            thread.Start();
            JsonElement created = CreateDevice(engine, "1", "keyboard", "keychron-q6", "wd-rt-1");
            string handle = S(created, "handle"), token = S(created, "token");
            Check(Ok(Apply(engine, handle, token, "keyboard", 1, KeyboardReport(new[] { "KeyA" }), leaseId: "rt-lease")), "apply");
            var sw = Stopwatch.StartNew();
            bool neutral = false;
            while (sw.ElapsedMilliseconds <= 500)
            {
                JsonElement st = State(engine, handle, token);
                if (StateOf(st) == "neutral") { neutral = true; break; }
                Thread.Sleep(5);
            }
            sw.Stop();
            Check(neutral, "watchdog neutralized within 500ms");
            Check(sw.ElapsedMilliseconds <= 500, "elapsed <= 500ms");
            Check(sw.ElapsedMilliseconds >= 50, "elapsed respects lease");
            lock (events) Check(events.Count >= 1, "watchdog event emitted");
        }
        finally
        {
            stop.Set();
            thread.Join(1000);
            engine.DisposeBackend();
        }
    }

    private static void EmergencyAndShutdown()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            JsonElement pad = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "em-pad");
            JsonElement kb = CreateDevice(engine, "2", "keyboard", "keychron-q6", "em-kb");
            string ph = S(pad, "handle"), pt = S(pad, "token");
            string kh = S(kb, "handle"), kt = S(kb, "token");
            Check(Ok(Apply(engine, ph, pt, "gamepad", 1, PadReport(true, 0.5), leaseId: "em-1")), "apply pad");
            Check(Ok(Apply(engine, kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA" }), leaseId: "em-2")), "apply kb");

            JsonElement stop = Send(engine, "emergencyStop");
            Check(Ok(stop) && B(stop, "emergency") && !B(stop, "cleared"), "emergency ok");
            Check(L(stop, "neutralizedCount") == 2 && B(stop, "neutralObserved"), "emergency neutralized 2");
            Check(stop.GetProperty("devices").GetArrayLength() == 2, "emergency device list");
            Check(StateOf(State(engine, ph, pt)) == "neutral", "pad neutral after emergency");
            Check(StateOf(State(engine, kh, kt)) == "neutral", "kb neutral after emergency");

            JsonElement applyBlocked = Apply(engine, ph, pt, "gamepad", 1, PadReport(), leaseId: "em-3");
            Check(!Ok(applyBlocked) && Code(applyBlocked) == "INVALID_STATE" && Detail(applyBlocked) == "EMERGENCY_STOP", "apply blocked");
            JsonElement createBlocked = CreateDevice(engine, "3", "mouse", "logitech-g502-hero", "em-mouse");
            Check(!Ok(createBlocked) && Code(createBlocked) == "INVALID_STATE", "create blocked");

            JsonElement clear = Send(engine, "emergencyStop", new Dictionary<string, object?> { ["clear"] = true });
            Check(Ok(clear) && !B(clear, "emergency") && B(clear, "cleared"), "emergency cleared");
            Check(Ok(Apply(engine, ph, pt, "gamepad", 1, PadReport(false, 0.0), leaseId: "em-4")), "apply after clear");

            int shutdown = engine.Shutdown("STDIN_EOF");
            Check(shutdown == 1, "shutdown neutralized one");
            Check(engine.IsClosed && engine.LastShutdownReason == "STDIN_EOF", "shutdown state");
            Check(StateOf(State(engine, ph, pt)) == "neutral", "neutral after shutdown");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void BackendFaultsTyped()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, HostLimits.DefaultLeaseMs);
        try
        {
            backend.InjectFault(null, "create");
            JsonElement createFail = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "fault-pad");
            Check(!Ok(createFail) && Code(createFail) == "BACKEND_ERROR" && Detail(createFail) == "CREATE_FAILED", "create fault");
            Check(engine.StatsSnapshot()["devices"] == 0, "no failed record");
            backend.ClearFaults();

            JsonElement kb = CreateDevice(engine, "2", "keyboard", "keychron-q6", "fault-kb");
            string kh = S(kb, "handle"), kt = S(kb, "token");
            backend.InjectFault(kh, "apply");
            JsonElement applyFail = Apply(engine, kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA" }), leaseId: "fa-1");
            Check(!Ok(applyFail) && Code(applyFail) == "BACKEND_ERROR" && Detail(applyFail) == "APPLY_FAILED", "apply fault");
            Check(B(applyFail, "neutralObserved"), "apply fault neutralized");
            Check(StateOf(State(engine, kh, kt)) == "neutral", "neutral after apply fault");
            backend.ClearFaults(kh);
            Check(Ok(Apply(engine, kh, kt, "keyboard", 2, KeyboardReport(new[] { "KeyA" }), leaseId: "fa-2")), "apply after fault cleared");
            Check(Ok(Neutralize(engine, kh, kt)), "cleanup kb");

            JsonElement mouse = CreateDevice(engine, "3", "mouse", "logitech-g502-hero", "fault-mouse");
            string mh = S(mouse, "handle"), mt = S(mouse, "token");
            Check(Ok(Apply(engine, mh, mt, "mouse", 3, MouseReport(1, 1, 0, 0), leaseId: "fm-1")), "mouse apply");
            backend.InjectFault(mh, "neutralize");
            JsonElement neutralFail = Neutralize(engine, mh, mt);
            Check(!Ok(neutralFail) && Code(neutralFail) == "BACKEND_ERROR" && Detail(neutralFail) == "NEUTRAL_FAILED", "neutral fail");
            Check(!B(neutralFail, "neutralObserved"), "neutral fail observed false");
            JsonElement faultState = State(engine, mh, mt);
            Check(StateOf(faultState) == "fault" && S(faultState.GetProperty("device"), "lastFault") == "DEVICE_NEUTRAL_TIMEOUT", "fault state");
            backend.ClearFaults(mh);
            Check(Ok(Neutralize(engine, mh, mt)), "neutral recover");
            Check(Ok(Apply(engine, mh, mt, "mouse", 3, MouseReport(0, 0, 0, 0), leaseId: "fm-2")), "mouse reapply");

            backend.InjectFault(mh, "destroy");
            JsonElement destroyFail = Destroy(engine, mh, mt);
            Check(!Ok(destroyFail) && Code(destroyFail) == "BACKEND_ERROR" && Detail(destroyFail) == "DESTROY_FAILED", "destroy fault");
            backend.ClearFaults(mh);
            Check(Ok(Destroy(engine, mh, mt)), "destroy after clear");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void RealBackendGateWithoutContext()
    {
        var denied = new HidMaestroBackend(false);
        try
        {
            Check(denied.StatusCode == "INCOMPATIBLE", "denied status");
            var engine = new HostEngine(denied, HostLimits.DefaultLeaseMs);
            JsonElement deniedCreate = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "real-denied");
            Check(!Ok(deniedCreate) && Code(deniedCreate) == "NOT_AUTHORIZED" && Detail(deniedCreate) == "REAL_BACKEND_NOT_ALLOWED", "denied create");
            Check(!denied.HmContextCreated, "denied no HMContext");
            JsonElement deniedProbe = Send(engine, "probe");
            Check(Ok(deniedProbe) && !B(deniedProbe, "hmProbeRun"), "denied probe not run");
        }
        finally
        {
            denied.Dispose();
        }

        var real = new HidMaestroBackend(true);
        try
        {
            string status = real.StatusCode;
            Check(HostCodes.ReadinessSet.Contains(status), "real status typed");
            var engine = new HostEngine(real, HostLimits.DefaultLeaseMs);
            JsonElement probe = Send(engine, "probe");
            Check(Ok(probe) && B(probe, "readOnly") && !B(probe, "hmContextCreated"), "real probe read-only");
            Check(S(probe, "status") == status, "real probe status");
            if (status != "READY")
            {
                JsonElement created = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "real-1");
                Check(!Ok(created) && Code(created) == status, "real create typed status");
                Check(S(created, "status") == status, "real create status field");
                Check(!real.HmContextCreated, "real no HMContext");
                var stats = engine.StatsSnapshot();
                Check(stats["devices"] == 0, "real no device record");
            }
            else
            {
                // On a host with an installed, trusted driver the selftest does
                // not create devices or an HMContext; POC runs only in the
                // separately approved disposable VM.
                Check(!real.HmContextCreated, "real READY not exercised in selftest");
            }
        }
        finally
        {
            real.Dispose();
        }
    }

    private static void NotElevatedContract()
    {
        // A03: NOT_ELEVATED is a typed host error code and is serialized as-is
        // (never collapsed to BACKEND_ERROR). Full privilege split needs an
        // owner decision; this only verifies the typed refusal contract.
        Check(Array.IndexOf(HostCodes.ErrorCodes, "NOT_ELEVATED") >= 0, "NOT_ELEVATED in ErrorCodes");
        Check(HostCodes.ErrorSet.Contains("NOT_ELEVATED"), "NOT_ELEVATED in ErrorSet");
        JsonElement error = Parse(HostFormat.Error("e1", "NOT_ELEVATED", "ELEVATION_REQUIRED", "NOT_ELEVATED"));
        Check(!Ok(error) && Code(error) == "NOT_ELEVATED" && Detail(error) == "ELEVATION_REQUIRED" &&
              S(error, "reason") == "NOT_ELEVATED", "NOT_ELEVATED formatted");

        // On a host without the driver the readiness refusal (NEEDS_INSTALL /
        // INCOMPATIBLE) wins because status is checked before elevation.
        var real = new HidMaestroBackend(true);
        try
        {
            string status = real.StatusCode;
            Check(HostCodes.ReadinessSet.Contains(status), "real status typed");
            var engine = new HostEngine(real, HostLimits.DefaultLeaseMs);
            if (status != "READY")
            {
                JsonElement notReady = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "contract-not-ready");
                Check(!Ok(notReady) && Code(notReady) == status && S(notReady, "status") == status,
                    "readiness refusal wins over elevation");
                Check(!real.HmContextCreated, "not-ready no HMContext");
            }
            else if (!real.Elevated)
            {
                JsonElement denied = CreateDevice(engine, "1", "gamepad", "xbox-360-wired", "contract-not-elevated");
                Check(!Ok(denied) && Code(denied) == "NOT_ELEVATED" && Detail(denied) == "ELEVATION_REQUIRED" &&
                      S(denied, "reason") == "NOT_ELEVATED", "ready non-elevated create typed NOT_ELEVATED");
                Check(!real.HmContextCreated, "NOT_ELEVATED no HMContext");
            }
            else
            {
                // Elevated READY host: no driver/HMContext call is made in selftest.
                Check(!real.HmContextCreated, "READY elevated not exercised in selftest");
            }
        }
        finally
        {
            real.Dispose();
        }
    }

    private static void KeyboardCodeMapAndUnsupportedReject()
    {
        // Parity guard for the guest allowlist (SUPPORTED_KEY_CODES in
        // src/renderer/play-input.mjs): every captured KeyboardEvent.code must
        // translate to a HID usage, otherwise the guest would send a key the
        // backend rejects.
        string[] supported =
        {
            "KeyA", "KeyZ", "Digit0", "Digit9", "F1", "F12", "F13", "F24",
            "Numpad0", "Numpad1", "Numpad9", "NumpadAdd", "NumpadSubtract",
            "NumpadMultiply", "NumpadDivide", "NumpadDecimal", "NumpadEnter",
            "NumpadEqual", "NumpadComma", "IntlBackslash", "ContextMenu",
            "IntlRo", "IntlYen", "Convert", "NonConvert", "KanaMode", "Lang1", "Lang2",
            "Space", "Enter", "Escape", "Tab", "Backspace", "Delete", "Insert", "Home",
            "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
            "Comma", "Period", "Slash", "Semicolon", "Quote", "BracketLeft", "BracketRight",
            "Backslash", "Minus", "Equal", "Backquote", "CapsLock", "NumLock", "ScrollLock",
            "Pause", "PrintScreen", "AudioVolumeMute", "AudioVolumeUp", "AudioVolumeDown",
            "Help", "Undo", "Cut", "Copy", "Paste", "Find", "Stop", "Again", "Select", "Props",
        };
        foreach (string code in supported)
            Check(HidMaestroBackend.MapKey(code).HasValue, "MapKey maps " + code);
        Check(HidMaestroBackend.MapKey("Numpad0") == HMKey.Keypad0, "Numpad0 -> Keypad0");
        Check(HidMaestroBackend.MapKey("Numpad1") == HMKey.Keypad1, "Numpad1 -> Keypad1");
        Check(HidMaestroBackend.MapKey("Numpad9") == HMKey.Keypad9, "Numpad9 -> Keypad9");
        Check(HidMaestroBackend.MapKey("NumpadEnter") == HMKey.KeypadEnter, "NumpadEnter -> KeypadEnter");
        Check(HidMaestroBackend.MapKey("NumpadAdd") == HMKey.KeypadPlus, "NumpadAdd -> KeypadPlus");
        Check(HidMaestroBackend.MapKey("F13") == HMKey.F13 && HidMaestroBackend.MapKey("F24") == HMKey.F24, "F13/F24 usages");
        Check(HidMaestroBackend.MapKey("IntlBackslash") == HMKey.NonUsBackslash, "IntlBackslash -> NonUsBackslash");
        Check(HidMaestroBackend.MapKey("ContextMenu") == HMKey.Application, "ContextMenu -> Application");
        Check(!HidMaestroBackend.MapKey("UnknownKey").HasValue, "unknown code maps to null");
        Check(!HidMaestroBackend.MapKey("F25").HasValue, "F25 maps to null");

        // A typed UNSUPPORTED apply refusal must not neutralize, fault or
        // rotate the lease: the device stays active on its previous snapshot
        // and the same lease can be reused once a valid snapshot arrives.
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, 400);
        try
        {
            JsonElement kb = CreateDevice(engine, "1", "keyboard", "keychron-q6", "map-kb");
            string h = S(kb, "handle"), t = S(kb, "token");
            Check(Ok(Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "KeyA" }), leaseId: "kb-1")), "initial apply");
            backend.InjectFault(h, "unsupported");
            JsonElement rejected = Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "Numpad1" }), leaseId: "kb-1");
            Check(!Ok(rejected) && Code(rejected) == "UNSUPPORTED" && Detail(rejected) == "KEY_CODE", "typed UNSUPPORTED reply");
            Check(!rejected.TryGetProperty("neutralObserved", out JsonElement _), "no neutralization on typed refusal");
            JsonElement stateReply = State(engine, h, t);
            Check(StateOf(stateReply) == "active", "device stays active after typed refusal");
            JsonElement device = stateReply.GetProperty("device");
            Check(device.GetProperty("armed").GetBoolean(), "device stays armed after typed refusal");
            Check(engine.StatsSnapshot()["neutralized"] == 0, "no neutralization counted");
            backend.ClearFaults(h);
            Check(Ok(Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "KeyA", "Numpad1" }), leaseId: "kb-1")),
                "same lease applies again after typed refusal");
            Check(Ok(Neutralize(engine, h, t)), "cleanup");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    private static void LeaseReplayAcrossRotationsAndEmergencyFaultRetry()
    {
        var backend = new MockDeviceBackend();
        var engine = new HostEngine(backend, 400);
        try
        {
            // L1 -> neutral -> L2 -> neutral -> L1 (same ownerGeneration) must be
            // rejected as LEASE_REPLAY; a third lease L3 is accepted.
            JsonElement kb = CreateDevice(engine, "1", "keyboard", "keychron-q6", "rot-kb");
            string h = S(kb, "handle"), t = S(kb, "token");
            Check(Ok(Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "KeyA" }), leaseId: "L1")), "L1 apply");
            Check(Ok(Neutralize(engine, h, t)), "neutral after L1");
            Check(Ok(Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "KeyB" }), leaseId: "L2")), "L2 apply");
            Check(Ok(Neutralize(engine, h, t)), "neutral after L2");
            JsonElement replay = Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "KeyC" }), leaseId: "L1");
            Check(!Ok(replay) && Code(replay) == "STALE_GENERATION" && Detail(replay) == "LEASE_REPLAY", "old lease L1 rejected after rotation");
            Check(Ok(Apply(engine, h, t, "keyboard", 1, KeyboardReport(new[] { "KeyD" }), leaseId: "L3")), "fresh lease L3 applies");
            Check(Ok(Destroy(engine, h, t)), "destroy kb");

            // emergencyStop must retry a fault device: a transient neutralize
            // failure must not leave a held key un-neutralized after the stop.
            JsonElement mouse = CreateDevice(engine, "2", "mouse", "logitech-g502-hero", "fault-em");
            string mh = S(mouse, "handle"), mt = S(mouse, "token");
            Check(Ok(Apply(engine, mh, mt, "mouse", 2, MouseReport(1, 1, 0, 0), leaseId: "fm-1")), "mouse apply");
            backend.InjectFault(mh, "neutralize");
            JsonElement nf = Neutralize(engine, mh, mt);
            Check(!Ok(nf) && StateOf(State(engine, mh, mt)) == "fault", "neutralize fault puts device into fault");
            backend.ClearFaults(mh);
            JsonElement stop = Send(engine, "emergencyStop");
            Check(Ok(stop) && B(stop, "emergency") && B(stop, "neutralObserved"), "emergency stop neutralObserved");
            Check(L(stop, "neutralizedCount") == 1 && stop.GetProperty("devices").GetArrayLength() == 1, "fault device retried by emergencyStop");
            Check(StateOf(State(engine, mh, mt)) == "neutral", "fault device neutralized after emergencyStop");
        }
        finally
        {
            engine.DisposeBackend();
        }
    }

    // Delegating test backend whose Create blocks until Gate is released, to
    // prove the watchdog neutralizes an expired device while a slow lifecycle
    // call for another device is still running.
    private sealed class SlowCreateBackend : IDeviceBackend
    {
        private readonly MockDeviceBackend _inner = new();
        public readonly ManualResetEventSlim Entered = new(false);
        public readonly ManualResetEventSlim Gate = new(false);
        public string Name => _inner.Name;
        public string Version => _inner.Version;
        public string Mode => _inner.Mode;
        public string StatusCode => _inner.StatusCode;
        public bool HmContextCreated => _inner.HmContextCreated;
        public bool DriverInstalled => _inner.DriverInstalled;
        public string SignatureStatus => _inner.SignatureStatus;
        public bool Elevated => _inner.Elevated;
        public int XInputLimit => _inner.XInputLimit;
        public IReadOnlyList<int> PhysicalXInput => _inner.PhysicalXInput;
        public IReadOnlyList<string> AllowedProfiles => _inner.AllowedProfiles;
        public BackendOutcome Create(string type, string profile, string identityKey, string handle)
        {
            if (identityKey == "slow-pad")
            {
                Entered.Set();
                Gate.Wait(5000);
            }
            return _inner.Create(type, profile, identityKey, handle);
        }
        public BackendOutcome Apply(string handle, NormalizedReport report) => _inner.Apply(handle, report);
        public BackendOutcome Neutralize(string handle) => _inner.Neutralize(handle);
        public BackendOutcome Destroy(string handle) => _inner.Destroy(handle);
        public BackendOutcome Health(string handle) => _inner.Health(handle);
        public Dictionary<string, object?> ProbeFields() => _inner.ProbeFields();
        public void Dispose() { Gate.Set(); _inner.Dispose(); }
    }

    private static void WatchdogNotBlockedBySlowCreate()
    {
        var backend = new SlowCreateBackend();
        var engine = new HostEngine(backend, 200);
        try
        {
            JsonElement kb = CreateDevice(engine, "1", "keyboard", "keychron-q6", "wd-slow-kb");
            string kh = S(kb, "handle"), kt = S(kb, "token");
            Check(Ok(Apply(engine, kh, kt, "keyboard", 1, KeyboardReport(new[] { "KeyA" }), leaseId: "slow-1")), "kb apply before slow create");

            // Another request (create of a slow gamepad on slot 2) blocks inside
            // backend.Create; the watchdog must still neutralize the keyboard
            // once its lease expires.
            JsonElement createReply = default;
            var creator = new Thread(() =>
            {
                createReply = CreateDevice(engine, "2", "gamepad", "xbox-360-wired", "slow-pad");
            }) { IsBackground = true };
            creator.Start();
            Check(backend.Entered.Wait(2000), "slow create entered backend");
            Thread.Sleep(320); // > 200 ms lease, creator is still blocked
            Check(creator.IsAlive, "create still blocked while watchdog runs");
            var sw = Stopwatch.StartNew();
            List<string> events = engine.CheckWatchdog();
            sw.Stop();
            Check(sw.ElapsedMilliseconds < 400, "watchdog returned while slow create is blocked (" + sw.ElapsedMilliseconds + " ms)");
            Check(events.Count == 1 && events[0].Contains("\"reason\":\"DEVICE_LEASE_EXPIRED\""), "watchdog event emitted during slow create");
            Check(events.Count == 1 && events[0].Contains("\"neutralObserved\":true"), "neutral observed during slow create");
            Check(creator.IsAlive, "create was still blocked after watchdog neutralization");
            backend.Gate.Set();
            Check(creator.Join(3000), "slow create finished after gate release");
            Check(Ok(createReply), "slow create reply ok after gate release");
            Check(StateOf(State(engine, kh, kt)) == "neutral", "expired keyboard neutralized while create blocked");
            Check(engine.StatsSnapshot()["devices"] == 2, "both devices registered");
        }
        finally
        {
            backend.Gate.Set();
            engine.DisposeBackend();
        }
    }

    private static void RealIdentityTokenFormat()
    {
        // Regression for the real READY createDevice path: HostEngine requires
        // a vi-<32 hex> identity token and the same identityKey must keep the
        // same token (no HMContext/driver call here, pure derivation check).
        string first = HidMaestroBackend.IdentityTokenFor("link-selftest-pad");
        string second = HidMaestroBackend.IdentityTokenFor("link-selftest-pad");
        string other = HidMaestroBackend.IdentityTokenFor("link-selftest-other");
        Check(HostFormat.IsValidIdentityToken(first), "identity token format");
        Check(string.Equals(first, second, StringComparison.Ordinal), "identity token stable");
        Check(!string.Equals(first, other, StringComparison.Ordinal), "identity token keyed");
        Check(first.Length == 35 && first.StartsWith("vi-", StringComparison.Ordinal), "identity token length");
    }
}
