// Local test fixture only: a TCP-only TURN server, bound to loopback.
// Pion TURN is MIT licensed: https://github.com/pion/turn.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"sync/atomic"

	"github.com/pion/turn/v5"
)

func main() {
	realm := "link-qa.invalid"
	username, password := os.Getenv("LINK_QA_TURN_USER"), os.Getenv("LINK_QA_TURN_PASSWORD")
	if username == "" || password == "" {
		panic("fixture credentials missing")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	var authenticated atomic.Int64
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(request *turn.RequestAttributes) (string, []byte, bool) {
			if request.Username != username {
				return "", nil, false
			}
			authenticated.Add(1)
			return username, turn.GenerateAuthKey(username, realm, password), true
		},
		ListenerConfigs: []turn.ListenerConfig{{Listener: listener,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1"},
		}},
	})
	if err != nil {
		panic(err)
	}
	defer server.Close()
	json.NewEncoder(os.Stdout).Encode(map[string]any{"port": listener.Addr().(*net.TCPAddr).Port})
	// Closing the parent-owned stdin shuts down all allocations and sockets.
	io.Copy(io.Discard, os.Stdin)
	fmt.Printf("{\"authenticated\":%d}\n", authenticated.Load())
}
