/**
 * amalit-server#8924 — the registry no longer holds the reservation a sign-up was about to confirm: the person took longer than
 * the reservation lasts (60 minutes), or the registry forgot it. Raised by `fed`'s `confirmRootInTx`, inside the claiming
 * transaction, so that transaction rolls back and nothing local exists. `withClaimedRoot` reserves again once.
 */
export class ReservationExpired extends Error {
  constructor() {
    super('The reservation for this name is no longer held by the registry.');
    this.name = 'ReservationExpired';
  }
}
