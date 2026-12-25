/**
 * The payment provider answered and said no, so no money moved and trying again is safe.
 * Any other error (a timeout, a dropped line, a server fault) leaves that unknown.
 */
export class ProviderRefused extends Error {}
