// Patterns for values that Zod has no check for. Look there first, then in the platform and the
// libraries already here. Add one only for a mistake people really make, and only one that
// established projects use, with a link to it: a pattern of our own holds guesses nobody checks.

/** As POSIX shells take one: https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap03.html#tag_03_216 */
export const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The longest name a label key has after its optional prefix. */
export const MAX_LABEL_NAME_LENGTH = 63;

/**
 * As Kubernetes takes one: https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/#syntax-and-character-set
 * With the `v` flag, as the HTML `pattern` attribute reads it. The name's first and last characters
 * are outside its repeated middle.
 */
export const LABEL_KEY = new RegExp(
  String.raw`^(?:(?=.{1,253}\/)[a-z0-9](?:[\-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[\-a-z0-9]*[a-z0-9])?)*\/)?[A-Za-z0-9](?:[\-_.A-Za-z0-9]{0,${MAX_LABEL_NAME_LENGTH - 2}}[A-Za-z0-9])?$`,
  "v",
);
