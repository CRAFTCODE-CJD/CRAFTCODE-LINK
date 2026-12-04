package main

import "io"

// Only a single pending hint is needed. A route notification is not proof
// that an existing connection has failed; the media owner verifies its path.
type routeHints chan struct{}

func newRouteHints() routeHints { return make(routeHints, 1) }

func (h routeHints) notify() {
	select {
	case h <- struct{}{}:
	default:
	}
}

func (h routeHints) flush(out io.Writer) error {
	select {
	case <-h:
		_, err := io.WriteString(out, "C\n")
		return err
	default:
		return nil
	}
}

// MIB_NOTIFICATION_TYPE values: parameter, add, delete, initial. Ignore
// registration confirmation and future/unknown callback kinds. Never read
// the route row or its interface/address/path details.
func (h routeHints) routeNotification(_ uintptr, row uintptr, kind uintptr) uintptr {
	if row != 0 && uint32(kind) < 3 {
		h.notify()
	}
	return 0
}
