/** What the Start page offers: the glasses it lists, the one selected, and whether Start can go. */
export type GlassesChoice<G> = {
  /** Only glasses in pairing mode: the scan's glasses that said their code, which a button press or an ownerless start opened. */
  listed: G[];
  selected?: G;
  canStart: boolean;
  /** None in pairing mode: tell the worker how to put the glasses in it. */
  hint: boolean;
};

/** A row of Engine's Mentra Live pairing scan (`MentraLivePairingGlasses`), as far as the choice reads it. */
type Scanned = {id: string; speaksCode: boolean; updateRequired?: boolean};

/**
 * The Start page's glasses selector. Older firmware lists without pairing mode, so another unit on the bench could be
 * picked by mistake: QC never offers those. The worker's choice stays while that unit is listed; otherwise the first
 * unit listed is selected (the scan lists in the order units opened pairing, so the unit just switched on comes
 * first), and Start is one tap.
 */
export function chooseGlasses<G extends Scanned>(scanned: readonly G[], chosenId: string | undefined): GlassesChoice<G> {
  const listed = scanned.filter(glasses => glasses.speaksCode && !glasses.updateRequired);
  const selected = listed.find(glasses => glasses.id === chosenId) ?? listed[0];
  return {listed, selected, canStart: selected !== undefined, hint: listed.length === 0};
}
