// Activity (copies, deleted items, uploads arriving, cache transfers) and
// contributions waiting for review.
export function activityRoutes(installation) {
  const { network, contributions, duplicates, changes } = installation;
  return {
    // Copies, deleted items, uploads still arriving and cache transfers.
    'GET /api/activity': async () => {
      const storage = network.storageStatus();
      return {
        items: await changes.activity(),
        uploads: contributions.uploads.uploading(),
        transfers: storage.jobs,
        recentTransfers: storage.recentTransfers,
      };
    },
    'POST /api/activity': async ({ body }) => {
      const { id, action } = await body();
      await changes.act(String(id), String(action));
      return { ok: true };
    },
    // Uploads waiting for approval in or below a tree folder.
    'GET /api/contributions': ({ query }) => ({
      items: duplicates.reviewed(contributions.pending(query.get('folder') || '')),
      stats: contributions.stats(),
    }),
    'POST /api/contributions/review': async ({ body }) => {
      const { files, action } = await body();
      return { results: await contributions.review(files, action) };
    },
  };
}
