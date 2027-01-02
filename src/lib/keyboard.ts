/**
 * True for an Enter press that is meant to send or submit.
 *
 * With an input method (Korean, Japanese, Chinese), Enter also commits the
 * text being composed; acting on it would send unfinished text. Safari fires
 * that keydown after composition has ended, so `isComposing` is already false
 * and only the keyCode 229 gives it away.
 */
export function isSubmitEnter(e: {
  key: string;
  keyCode: number;
  nativeEvent: { isComposing: boolean };
}): boolean {
  return e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229;
}
