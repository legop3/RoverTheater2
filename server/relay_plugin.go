// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media still uses ordinary Bitswap.
package loader

import (
 "context"
 "encoding/json"
 "encoding/binary"
 "regexp"
 "fmt"
 "io"
 "net"
 "net/http"
 "os"
 "time"

 "github.com/ipfs/kubo/core"
 "github.com/ipfs/kubo/plugin"
 "github.com/libp2p/go-libp2p/core/network"
 "github.com/libp2p/go-libp2p/core/peer"
 "github.com/libp2p/go-libp2p/core/protocol"
 "github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
 "github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
)

const catalogProtocol = protocol.ID("/rovertheater2/catalog/1")
const catalogMax = 16<<20
const libraryProtocol = protocol.ID("/rovertheater2/library/1")
const sourceProtocol = protocol.ID("/rovertheater2/source/1")
var sourceID = regexp.MustCompile(`^[a-f0-9]{64}// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media still uses ordinary Bitswap.
package loader

import (
 "context"
 "encoding/json"
 "encoding/binary"
 "regexp"
 "fmt"
 "io"
 "net"
 "net/http"
 "os"
 "time"

 "github.com/ipfs/kubo/core"
 "github.com/ipfs/kubo/plugin"
 "github.com/libp2p/go-libp2p/core/network"
 "github.com/libp2p/go-libp2p/core/peer"
 "github.com/libp2p/go-libp2p/core/protocol"
 "github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
 "github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
)

const catalogProtocol = protocol.ID("/rovertheater2/catalog/1")
)
type rt2Network struct { repo string; server *http.Server; relay *relay.Relay }
func init(){Preload(&rt2Network{})}
func (*rt2Network) Name()string{return "rovertheater2-network"}
func (*rt2Network) Version()string{return "1"}
func(p *rt2Network) Init(env *plugin.Environment)error{p.repo=env.Repo;return nil}
func(p *rt2Network) Start(n *core.IpfsNode)error{
 port:=os.Getenv("RT2_CONTROL_PORT")
 if port==""{return nil}
 h:=n.PeerHost
 if h==nil{return fmt.Errorf("online Kubo required")}
 if os.Getenv("RT2_RELAY")=="1"{
  resources:=relay.DefaultResources()
  // Bitswap ignores limited circuits. Egress rate is enforced outside
  // libp2p by the installation-wide traffic controller.
  resources.Limit=nil
  resources.MaxReservations=32
  resources.MaxCircuits=4
  resources.MaxReservationsPerIP=4
  var err error
  p.relay,err=relay.New(h,relay.WithResources(resources))
  if err!=nil{return err}
 }
 h.SetStreamHandler(catalogProtocol,func(s network.Stream){
  defer s.Close()
  s.SetDeadline(time.Now().Add(30*time.Second))
  file,err:=os.Open(p.repo+"/rt2-catalog.json")
  if err!=nil{io.WriteString(s,"[]");return}
  defer file.Close()
  stat,err:=file.Stat()
  if err!=nil||stat.Size()>catalogMax{s.Reset();return}
  if _,err=io.Copy(s,file);err!=nil{s.Reset()}
 })
 h.SetStreamHandler(libraryProtocol,func(s network.Stream){
  defer s.Close()
  s.SetDeadline(time.Now().Add(30*time.Second))
  f,err:=os.Open(p.repo+"/rt2-library.json")
  if err!=nil{io.WriteString(s,"{\"version\":1,\"sources\":[],\"streams\":[]}");return}
  defer f.Close()
  stat,err:=f.Stat();if err!=nil||stat.Size()>catalogMax{s.Reset();return}
  if _,err=io.Copy(s,f);err!=nil{s.Reset()}
 })
 h.SetStreamHandler(sourceProtocol,func(s network.Stream){
  defer s.Close()
  s.SetReadDeadline(time.Now().Add(10*time.Second))
  id:=make([]byte,64)
  if _,err:=io.ReadFull(s,id);err!=nil||!sourceID.Match(id){s.Reset();return}
  s.SetDeadline(time.Now().Add(24*time.Hour))
  ctx,cancel:=context.WithTimeout(context.Background(),24*time.Hour);defer cancel()
  req,_:=http.NewRequestWithContext(ctx,"GET","http://127.0.0.1:17881/"+string(id),nil)
  resp,err:=http.DefaultClient.Do(req)
  var length uint64
  if err==nil{defer resp.Body.Close();if resp.StatusCode==200&&resp.ContentLength>0&&resp.ContentLength<=1e13{length=uint64(resp.ContentLength)}}
  if err:=binary.Write(s,binary.BigEndian,length);err!=nil||length==0{return}
  if _,err=io.CopyN(s,resp.Body,int64(length));err!=nil{s.Reset()}
 })
 mux:=http.NewServeMux()
 reply:=func(w http.ResponseWriter,v any,err error){
  w.Header().Set("Content-Type","application/json")
  if err!=nil{w.WriteHeader(502);v=map[string]string{"error":err.Error()}}
  json.NewEncoder(w).Encode(v)
 }
 mux.HandleFunc("/status",func(w http.ResponseWriter,r *http.Request){
  type conn struct { Peer string; Remote string; Limited bool }
  conns:=[]conn{}
  for _,c:=range h.Network().Conns(){conns=append(conns,conn{c.RemotePeer().String(),c.RemoteMultiaddr().String(),c.Stat().Limited})}
  addresses:=[]string{}
  for _,a:=range h.Addrs(){addresses=append(addresses,a.String())}
  reply(w,map[string]any{"id":h.ID().String(),"relay":p.relay!=nil,"connections":conns,"addresses":addresses},nil)
 })
 mux.HandleFunc("/reserve",func(w http.ResponseWriter,r *http.Request){
  if r.Method!="POST"{w.WriteHeader(405);return}
  ai,err:=peer.AddrInfoFromString(r.URL.Query().Get("address"))
  if err!=nil{reply(w,nil,err);return}
  ctx,cancel:=context.WithTimeout(r.Context(),20*time.Second);defer cancel()
  if err=h.Connect(ctx,*ai);err!=nil{reply(w,nil,err);return}
  res,err:=client.Reserve(ctx,h,*ai)
  if err!=nil{reply(w,nil,err);return}
  h.ConnManager().Protect(ai.ID,"rt2-reservation")
  reply(w,map[string]any{"expiration":res.Expiration,"limit_data":res.LimitData},nil)
 })
 mux.HandleFunc("/dial",func(w http.ResponseWriter,r *http.Request){
  if r.Method!="POST"{w.WriteHeader(405);return}
  ai,err:=peer.AddrInfoFromString(r.URL.Query().Get("address"))
  if err!=nil{reply(w,nil,err);return}
  ctx,cancel:=context.WithTimeout(r.Context(),12*time.Second);defer cancel()
  err=h.Connect(network.WithAllowLimitedConn(ctx,"rt2 discovery"),*ai)
  reply(w,map[string]bool{"connected":err==nil},err)
 })
 mux.HandleFunc("/source",func(w http.ResponseWriter,r *http.Request){
  id,err:=peer.Decode(r.URL.Query().Get("peer"));key:=r.URL.Query().Get("id")
  if err!=nil||!sourceID.MatchString(key){http.Error(w,"Invalid source",400);return}
  ctx,cancel:=context.WithTimeout(r.Context(),24*time.Hour);defer cancel()
  s,err:=h.NewStream(network.WithAllowLimitedConn(ctx,"rt2 original"),id,sourceProtocol)
  if err!=nil{http.Error(w,"Original offline",502);return}
  defer s.Reset()
  s.SetDeadline(time.Now().Add(24*time.Hour))
  if _,err=io.WriteString(s,key);err!=nil{http.Error(w,"Original request failed",502);return}
  var length uint64
  if err=binary.Read(s,binary.BigEndian,&length);err!=nil||length==0||length>1e13{http.Error(w,"Original unavailable",502);return}
  w.Header().Set("Content-Type","application/octet-stream")
  w.Header().Set("Content-Length",fmt.Sprint(length))
  w.WriteHeader(200)
  io.CopyN(w,s,int64(length))
 })
 catalogHandler:=func(proto protocol.ID)http.HandlerFunc{return func(w http.ResponseWriter,r *http.Request){
  id,err:=peer.Decode(r.URL.Query().Get("peer"))
  if err!=nil{reply(w,nil,err);return}
  ctx,cancel:=context.WithTimeout(r.Context(),30*time.Second);defer cancel()
  s,err:=h.NewStream(network.WithAllowLimitedConn(ctx,"rt2 catalog"),id,proto)
  if err!=nil{reply(w,nil,err);return}
  defer s.Close()
  s.SetDeadline(time.Now().Add(30*time.Second))
  data,err:=io.ReadAll(io.LimitReader(s,catalogMax+1))
  if err!=nil||len(data)>catalogMax||!json.Valid(data){reply(w,nil,fmt.Errorf("invalid remote catalog: %v",err));return}
  reply(w,json.RawMessage(data),nil)
 }}
 mux.HandleFunc("/catalog",catalogHandler(catalogProtocol))
 mux.HandleFunc("/library",catalogHandler(libraryProtocol))
 listener,err:=net.Listen("tcp","127.0.0.1:"+port)
 if err!=nil{if p.relay!=nil{p.relay.Close()};return err}
 p.server=&http.Server{Handler:mux,ReadHeaderTimeout:5*time.Second}
 go p.server.Serve(listener)
 return nil
}
func(p *rt2Network) Close()error{
 if p.server!=nil{p.server.Close()}
 if p.relay!=nil{return p.relay.Close()}
 return nil
}
