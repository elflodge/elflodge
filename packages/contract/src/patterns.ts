// Patterns for values that Zod has no check for. Look there first, then in the platform and the
// libraries already here. Add one only for a mistake people really make, and only one that
// established projects use, with a link to it: a pattern of our own holds guesses nobody checks.

/** As POSIX shells take one: https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap03.html#tag_03_216 */
export const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * As Stripe takes a metadata key: https://docs.stripe.com/metadata
 * Any text without square brackets, which hold the key in a list's `labels[key]=value` filter.
 */
export const LABEL_KEY = /^[^\[\]]+$/v;
