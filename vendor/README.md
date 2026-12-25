Private review dependency only

hadron-memory-access-control-0.4.0.tgz is built from private
access-control-private commit 8b0b57d0cbd329208e80e073687a3704ebadc369 (access-control-private main, with #3b and #3c: access-control-private#3, dc851e73).
The source package passed its full tests, typecheck and build before packing.

Reproduce: pnpm install --frozen-lockfile; pnpm test; pnpm typecheck;
pnpm build; pnpm pack --pack-destination <server>/vendor.

Do not publish this archive or switch to npm during private review.
The coordinated landing sequence is recorded on hadron-internal#14.
