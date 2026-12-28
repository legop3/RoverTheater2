// What each HTTP read of a file waited for, for diagnostics.
package loader

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	uio "github.com/ipfs/boxo/ipld/unixfs/io"
	"github.com/ipfs/go-cid"
)

// One HTTP read of a file by mpv: how long the first block took, the time
// spent waiting inside reads (the blocks playback waited for), and, while a
// read waits, where in the file and since when. Times are Unix milliseconds.
type read struct {
	ID        int64  `json:"id"`
	CID       string `json:"cid"`
	Range     string `json:"range"`
	Started   int64  `json:"started"`
	Ended     int64  `json:"ended"`
	RootMs    int64  `json:"rootMs"`
	Offset    int64  `json:"offset"`
	Served    int64  `json:"served"`
	WaitMs    int64  `json:"waitMs"`
	MaxWaitMs int64  `json:"maxWaitMs"`
	// Reads that waited more than a second.
	Slow      int    `json:"slow"`
	WaitingMs int64  `json:"waitingMs"`
	Error     string `json:"error,omitempty"`
	waiting   time.Time
}

// The file's reader, timed for its read record.
type timedReader struct {
	uio.DagReader
	p *rt2Network
	r *read
}

func (t timedReader) Read(b []byte) (int, error) {
	start := time.Now()
	t.p.mu.Lock()
	t.r.waiting = start
	t.p.mu.Unlock()
	n, err := t.DagReader.Read(b)
	ms := time.Since(start).Milliseconds()
	t.p.mu.Lock()
	t.r.waiting = time.Time{}
	t.r.Served += int64(n)
	t.r.Offset += int64(n)
	t.r.WaitMs += ms
	if ms > t.r.MaxWaitMs {
		t.r.MaxWaitMs = ms
	}
	if ms > 1000 {
		t.r.Slow++
	}
	// mpv closing a read it no longer needs is not a failure.
	if err != nil && err != io.EOF && !errors.Is(err, context.Canceled) {
		t.r.Error = err.Error()
	}
	t.p.mu.Unlock()
	return n, err
}

func (t timedReader) Seek(offset int64, whence int) (int64, error) {
	at, err := t.DagReader.Seek(offset, whence)
	if err == nil {
		t.p.mu.Lock()
		t.r.Offset = at
		t.p.mu.Unlock()
	}
	return at, err
}

// Record a read; the last 64 are kept.
func (p *rt2Network) begin(c cid.Cid, r *http.Request) *read {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.readID++
	x := &read{ID: p.readID, CID: c.String(), Range: r.Header.Get("Range"), Started: time.Now().UnixMilli()}
	p.reads = append(p.reads, x)
	if len(p.reads) > 64 {
		p.reads = p.reads[len(p.reads)-64:]
	}
	return x
}
