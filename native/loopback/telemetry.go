package main

import (
	"fmt"
	"time"
)

// Diagnostic counters only: positions and timestamps remain in this process.
// Limit every field to the JS safe integer range; stdout is still raw PCM.
const maxDiagnosticCounter uint64 = 9007199254740991

const (
	bufferDiscontinuity  = 1
	bufferSilent         = 2
	bufferTimestampError = 4
)

type captureStats struct {
	mmcssActive, packetCount, discontinuityCount, timestampErrorCount    uint64
	positionSamples, positionGapFrames, clockSamples, clockBackstepCount uint64
	writePeakUs, slowWriteCount                                          uint64
	lastPosition, lastQPC                                                uint64
	lastFrames                                                           uint32
	validPrevious                                                        bool
}

func addDiagnostic(dst *uint64, n uint64) {
	if n > maxDiagnosticCounter-*dst {
		*dst = maxDiagnosticCounter
		return
	}
	*dst += n
}

func (s *captureStats) recordPacket(flags, frames uint32, position, qpc uint64) {
	if frames == 0 {
		return
	}
	addDiagnostic(&s.packetCount, 1)
	if flags&bufferDiscontinuity != 0 {
		// A flag (including on the first packet) is not proof of missing sound.
		addDiagnostic(&s.discontinuityCount, 1)
	}
	if flags&bufferTimestampError != 0 {
		addDiagnostic(&s.timestampErrorCount, 1)
		s.validPrevious = false
		return
	}
	if s.validPrevious {
		// Zero or unchanging device positions/QPC can occur with a virtual
		// process loopback. Do not claim that such fields were measured.
		if s.lastPosition != 0 && position > s.lastPosition {
			addDiagnostic(&s.positionSamples, 1)
			delta := position - s.lastPosition
			if delta > uint64(s.lastFrames) {
				addDiagnostic(&s.positionGapFrames, delta-uint64(s.lastFrames))
			}
		}
		if qpc != 0 && s.lastQPC != 0 && qpc != s.lastQPC {
			addDiagnostic(&s.clockSamples, 1)
			if qpc < s.lastQPC {
				addDiagnostic(&s.clockBackstepCount, 1)
			}
		}
	}
	s.lastPosition, s.lastQPC, s.lastFrames = position, qpc, frames
	s.validPrevious = true
}

func (s *captureStats) recordWrite(elapsed time.Duration) {
	if elapsed >= 10*time.Millisecond {
		addDiagnostic(&s.slowWriteCount, 1)
	}
	if elapsed > 0 {
		us := uint64(elapsed.Microseconds())
		if us > s.writePeakUs {
			s.writePeakUs = min(us, maxDiagnosticCounter)
		}
	}
}

func (s *captureStats) report() string {
	// Fixed prefix + ten nonnegative integers. Never write capture contents,
	// device identifiers, absolute positions, timestamps, or OS errors here.
	return fmt.Sprintf("CCPCMSTAT1 %d %d %d %d %d %d %d %d %d %d\n",
		s.mmcssActive, s.packetCount, s.discontinuityCount, s.timestampErrorCount,
		s.positionSamples, s.positionGapFrames, s.clockSamples, s.clockBackstepCount,
		s.writePeakUs, s.slowWriteCount)
}
