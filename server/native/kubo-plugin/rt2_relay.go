// Relay slots on the other installations, for peers that cannot be dialed.
package loader

import (
	"context"
	"time"

	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/proto"
	ma "github.com/multiformats/go-multiaddr"
)

// Keep a relay slot on every installation connected directly, renewed
// before it expires.
func (p *rt2Network) reserve(ctx context.Context, h host.Host) {
	for {
		for _, id := range h.Network().Peers() {
			p.mu.Lock()
			until := p.slots[id]
			p.mu.Unlock()
			if time.Until(until) > 10*time.Minute || !direct(h, id) {
				continue
			}
			if hop, _ := h.Peerstore().SupportsProtocols(id, proto.ProtoIDv2Hop); len(hop) == 0 {
				continue
			}
			rctx, done := context.WithTimeout(ctx, 15*time.Second)
			r, err := client.Reserve(rctx, h, peer.AddrInfo{ID: id})
			done()
			p.mu.Lock()
			if err == nil {
				p.slots[id] = r.Expiration
			} else {
				delete(p.slots, id)
			}
			p.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(20 * time.Second):
		}
	}
}

// Whether a peer is connected other than through a relay.
func direct(h host.Host, id peer.ID) bool {
	for _, c := range h.Network().ConnsToPeer(id) {
		if _, err := c.RemoteMultiaddr().ValueForProtocol(ma.P_CIRCUIT); err != nil {
			return true
		}
	}
	return false
}
