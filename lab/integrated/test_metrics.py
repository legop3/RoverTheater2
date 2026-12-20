"""Small deterministic checks for the operational report calculations."""
import unittest
from unittest.mock import patch
import operational
from operational import transfer_metrics, resource_metrics
from run import unavailable_replica


class TransferMetricsTest(unittest.TestCase):
    def test_cache_members_get_dedicated_lan_workers_in_every_profile(self):
        for count in (4,10,20):
            services={"home-"+h:{"networks":{"lan-"+h:{}}} for h in "abc"}
            services.update({"discovery-a":{"entrypoint":["python3","lan-discovery.py"]},
                             "bandwidth-a":{"image":"fixture"}})
            households=operational.add_cache_nodes(services,lambda name:name,"fixture",count)
            self.assertEqual(sum(map(len,households.values())),count)
            addresses=set()
            for node,h,_ in operational.scale_members(count):
                worker=services["discovery-"+node]
                reader=services["theater-"+node]
                self.assertEqual(worker["network_mode"],reader["network_mode"])
                self.assertEqual(worker["volumes"],[operational.named("discovery-"+node,"/run/rt-discovery")])
                self.assertIn(operational.named("discovery-"+node,"/run/rt-discovery",True),reader["volumes"])
                addresses.add(services["home-"+node]["networks"]["lan-"+h]["ipv4_address"])
            self.assertEqual(len(addresses),count-4)

    def test_budget_tracks_readers_and_measured_link_with_hard_ceiling(self):
        def budget(rate, readers):
            return operational.playback_budget(1000000, readers,
                {"a":dict(configured_kbps=1000,kbps=rate)})
        self.assertEqual(budget(2000,1),(8,192))
        self.assertEqual(budget(800,2),(20,210))
        self.assertEqual(budget(1,2),(32,228))

    def test_replicas_count_bytes_once_per_installation_across_pages(self):
        def page(node, query):
            offset = int(query.split("offset=")[1])
            cid = "other" if node == "a" and offset == 1 else "shared"
            return dict(total=2, items=[dict(stored=True, cid=cid, name=cid, size=25)])
        observations = {}
        with patch.object(operational, "api", page), patch.dict(operational.REPORT, observations=observations):
            operational.replica_inventory(["a","cache-1"])
        result = observations["replication"]
        self.assertEqual(result["unique_bytes"], 50)
        self.assertEqual(result["replica_bytes"], 75)
        self.assertEqual(result["by_cid"]["shared"]["nodes"], ["a","cache-1"])

    def test_resource_limits_require_coverage_and_detect_transient_peaks(self):
        def sample(memory, tasks, data):
            return dict(docker_stats=[dict(Name="lab-theater-a-1", PIDs=str(tasks),
                        MemUsage=memory+" / 4GiB")],
                        nodes={"a": dict(disk_kib=f"{data} /data\n100 /media")})
        normal = sample("512MiB", 70, 400)
        def passes(rows):
            return resource_metrics(rows, ["a"], "lab")["a"]["passed"]
        self.assertTrue(passes([normal,normal]))
        self.assertFalse(passes([normal]))
        for peak in (sample("1GiB",70,400), sample("55MiB",257,400), sample("55MiB",75,500000)):
            self.assertFalse(passes([normal,peak,normal]))

    def test_offline_title_with_unrelated_live_search_results(self):
        stream = dict(kind="file",name="New Hampshire public access.m3u",available=True)
        original = dict(kind="file",name="shared.mp4",available=True)
        copy = dict(kind="file",name="shared.mp4",cid="fixture",available=False)
        self.assertTrue(unavailable_replica([stream,copy],"fixture"))
        self.assertFalse(unavailable_replica([stream,copy,original],"fixture"))
        self.assertFalse(unavailable_replica([stream],"fixture"))
        self.assertFalse(unavailable_replica([copy],"other"))

    def test_repeated_jobs_and_restarted_counters(self):
        def sample(t, sent, queued, outcome):
            job = dict(id=0, queuedAt=queued, outcome=outcome, waitMs=4, longestGapMs=12)
            return {"nodes":{"a":{"wire":{"at":t,"sent":sent},"recentTransfers":[job]}}}
        result = transfer_metrics([
            sample(1,100,1,"complete"), sample(2,10100,1,"complete"),
            sample(3,1,3,"failed"), {"nodes":{}}, sample(4,1001,4,"cancelled"),
        ])
        self.assertEqual(result["a"]["peak_sampled_egress_kbps"],80)
        self.assertEqual(result["a"]["observed_transfers"],3)
        self.assertEqual(result["a"]["observed_failed"],1)
        self.assertEqual(result["a"]["observed_cancelled"],1)
        self.assertIsNone(result["b"]["peak_sampled_egress_kbps"])


if __name__ == "__main__":
    unittest.main()
