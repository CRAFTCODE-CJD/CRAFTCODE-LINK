package main

import (
	"testing"
	"time"
)

func TestCaptureStatsPacketFlagsAndPositions(t *testing.T) {
	var s captureStats
	s.recordPacket(bufferDiscontinuity, 0, 0, 0) // empty GetBuffer result
	s.recordPacket(bufferDiscontinuity, 480, 0, 0)
	s.recordPacket(bufferSilent, 480, 0, 0)
	if s.packetCount != 2 || s.discontinuityCount != 1 || s.positionSamples != 0 || s.clockSamples != 0 {
		t.Fatalf("unsupported positions reported as valid: %+v", s)
	}
	s.recordPacket(0, 480, 480, 100000)
	s.recordPacket(bufferSilent, 480, 960, 200000)
	s.recordPacket(bufferDiscontinuity, 480, 1920, 300000)
	s.recordPacket(bufferTimestampError, 480, 2000000000, 1)
	s.recordPacket(0, 480, 2400, 400000)
	s.recordPacket(0, 480, 2880, 399999)
	if s.packetCount != 8 || s.discontinuityCount != 2 || s.timestampErrorCount != 1 ||
		s.positionSamples != 3 || s.positionGapFrames != 480 || s.clockSamples != 3 || s.clockBackstepCount != 1 {
		t.Fatalf("unexpected capture stats: %+v", s)
	}
}

func TestCaptureStatsReportIsBoundedAndNumerical(t *testing.T) {
	var s captureStats
	s.mmcssActive = 1
	s.recordPacket(0, 480, 11743, 25197)
	s.recordWrite(333 * time.Microsecond)
	s.recordWrite(11*time.Millisecond + 250*time.Microsecond)
	s.recordWrite(8 * time.Millisecond)
	want := "CCPCMSTAT1 1 1 0 0 0 0 0 0 11250 1\n"
	if got := s.report(); got != want {
		t.Fatalf("unexpected diagnostics: %q, want %q", got, want)
	}
	s.packetCount = maxDiagnosticCounter
	s.recordPacket(0, 480, ^uint64(0), 25500)
	if s.packetCount != maxDiagnosticCounter || s.positionGapFrames != maxDiagnosticCounter || len(s.report()) > 192 {
		t.Fatalf("diagnostic counter overflow: %+v", s)
	}
}
