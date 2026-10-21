Private review dependency only

hadron-memory-access-control-0.4.0.tgz is built from private
access-control-private commit bb271dd823a876053cee59213a8a6a43072f3d10.
The source package passed its full tests, typecheck and build before packing.

Reproduce: pnpm install --frozen-lockfile; pnpm test; pnpm typecheck;
pnpm build; pnpm pack --pack-destination <server>/vendor.

Do not publish this archive or switch to npm during private review.
The coordinated landing sequence is recorded on hadron-internal#14.
