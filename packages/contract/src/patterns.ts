// Patterns for values that Zod has no check for. Look there first, then in the platform and the
// libraries already here. Add one only for a mistake people really make, and only one that
// established projects use, with a link to it: a pattern of our own holds guesses nobody checks.

/** As POSIX shells take one: https://pubs.opengroup.org/onlinepubs/9799919799/basedefs/V1_chap03.html#tag_03_216 */
export const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** As OCI writes a digest: https://github.com/opencontainers/image-spec/blob/main/descriptor.md#sha-256 */
export const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** As an HTML month input writes one: https://html.spec.whatwg.org/multipage/common-microsyntaxes.html#months */
export const YEAR_MONTH = /^(?!0000)[0-9]{4}-(?:0[1-9]|1[0-2])$/;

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
