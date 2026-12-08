/**
 * Host half of dsh-turn-cost-lite.
 *
 * The plugin is client-only: the whole feature is a slot rendered inside the
 * conversation, priced from usage the host already reports to the page. There is
 * nothing to compute, persist or expose on the host side, so `apply` stays empty
 * on purpose — importing this module is enough to declare the bundle.
 */
export function apply() {}
