export interface SelectionRange {
  start: number;
  end: number;
}

export interface BufferParts {
  before: string;
  unsettled: string;
  after: string;
}

function needsLeadingSpace(prefix: string, nextText: string): boolean {
  if (!prefix || !nextText) return false;
  if (/\s$/.test(prefix)) return false;
  if (/^[,.;:!?)\]}]/.test(nextText)) return false;
  return true;
}

/**
 * Tracks an unsettled dictation range `[unsettledStart, unsettledEnd]` inside a
 * live editable `<textarea>` so:
 *  - Settled text before and after the unsettled range can be edited freely during dictation.
 *  - Edits before the unsettled range automatically shift `[unsettledStart, unsettledEnd]`.
 *  - Unsettled interim text is isolated for gray styling and protected from accidental edits.
 *  - Committing a finalized segment settles ONLY `[unsettledStart, unsettledEnd]` without
 *    ever clobbering user edits elsewhere in the textarea.
 */
export class TranscriptBuffer {
  text = "";
  unsettledStart = 0;
  unsettledEnd = 0;
  private unsettledRaw = "";

  get hasUnsettled(): boolean {
    return this.unsettledEnd > this.unsettledStart;
  }

  getParts(): BufferParts {
    return {
      before: this.text.slice(0, this.unsettledStart),
      unsettled: this.text.slice(this.unsettledStart, this.unsettledEnd),
      after: this.text.slice(this.unsettledEnd),
    };
  }

  /** Resets buffer to pure settled text (e.g. on initial load or Clear). */
  reset(settledText: string): void {
    this.text = settledText;
    this.unsettledStart = settledText.length;
    this.unsettledEnd = settledText.length;
    this.unsettledRaw = "";
  }

  /** Anchors where new live dictation will stream into the textarea. */
  anchorAt(position: number): void {
    const clamped = Math.max(0, Math.min(this.text.length, position));
    if (this.hasUnsettled) {
      this.clearUnsettled();
    }
    this.unsettledStart = clamped;
    this.unsettledEnd = clamped;
    this.unsettledRaw = "";
  }

  /** Updates the live unsettled (gray) interim text inside `[unsettledStart, unsettledEnd]`. */
  setUnsettled(partialText: string, sel?: SelectionRange): SelectionRange | undefined {
    const cleaned = partialText.trim();
    const prefix = this.text.slice(0, this.unsettledStart);
    const suffix = this.text.slice(this.unsettledEnd);

    const inserted = cleaned
      ? (needsLeadingSpace(prefix, cleaned) ? ` ${cleaned}` : cleaned)
      : "";

    const oldEnd = this.unsettledEnd;
    const newEnd = this.unsettledStart + inserted.length;
    const delta = newEnd - oldEnd;

    this.text = prefix + inserted + suffix;
    this.unsettledEnd = newEnd;
    this.unsettledRaw = inserted;

    return sel ? adjustSelectionForRangeEdit(sel, this.unsettledStart, oldEnd, delta) : undefined;
  }

  /** Replaces `[unsettledStart, unsettledEnd]` with finalized settled text and advances anchor. */
  commitSegment(segmentText: string, sel?: SelectionRange): SelectionRange | undefined {
    const cleaned = segmentText.trim();
    if (!cleaned) {
      return this.setUnsettled("", sel);
    }

    const prefix = this.text.slice(0, this.unsettledStart);
    const suffix = this.text.slice(this.unsettledEnd);
    const inserted = needsLeadingSpace(prefix, cleaned) ? ` ${cleaned}` : cleaned;

    const oldEnd = this.unsettledEnd;
    const newAnchor = this.unsettledStart + inserted.length;
    const delta = newAnchor - oldEnd;

    this.text = prefix + inserted + suffix;
    this.unsettledStart = newAnchor;
    this.unsettledEnd = newAnchor;
    this.unsettledRaw = "";

    return sel ? adjustSelectionForRangeEdit(sel, this.unsettledStart - inserted.length, oldEnd, delta) : undefined;
  }

  /** Drops any remaining unsettled text when dictation ends or aborts. */
  clearUnsettled(sel?: SelectionRange): SelectionRange | undefined {
    if (!this.hasUnsettled) return sel;
    const oldEnd = this.unsettledEnd;
    const delta = this.unsettledStart - oldEnd;
    this.text = this.text.slice(0, this.unsettledStart) + this.text.slice(this.unsettledEnd);
    this.unsettledEnd = this.unsettledStart;
    this.unsettledRaw = "";
    return sel ? adjustSelectionForRangeEdit(sel, this.unsettledStart, oldEnd, delta) : undefined;
  }

  /**
   * Returns true if a `beforeinput` edit would modify the protected gray unsettled slice,
   * preventing accidental edits to live unsettled words while keeping all white text editable.
   */
  isEditBlocked(selStart: number, selEnd: number, inputType: string): boolean {
    if (!this.hasUnsettled) return false;
    const start = Math.min(selStart, selEnd);
    const end = Math.max(selStart, selEnd);

    // Non-collapsed selection overlapping unsettled range
    if (start !== end) {
      return start < this.unsettledEnd && end > this.unsettledStart;
    }

    // Collapsed cursor strictly inside unsettled range
    if (start > this.unsettledStart && start < this.unsettledEnd) {
      return true;
    }

    // Backspace immediately after unsettled range would eat into unsettled text
    if (start === this.unsettledEnd && inputType.startsWith("delete") && inputType.includes("Backward")) {
      return true;
    }

    // Forward-delete immediately before unsettled range would eat into unsettled text
    if (start === this.unsettledStart && inputType.startsWith("delete") && inputType.includes("Forward")) {
      return true;
    }

    return false;
  }

  /**
   * Reconciles a user edit performed on the textarea, shifting `[unsettledStart, unsettledEnd]`
   * whenever text before the unsettled range grew or shrank.
   */
  applyUserEdit(newText: string, newCursorPos?: number): void {
    const oldText = this.text;
    if (newText === oldText) return;

    if (!this.hasUnsettled) {
      const delta = newText.length - oldText.length;
      const editPos = findFirstDiffIndex(oldText, newText);
      if (editPos <= this.unsettledStart) {
        this.unsettledStart = Math.max(0, Math.min(newText.length, this.unsettledStart + delta));
        this.unsettledEnd = this.unsettledStart;
      } else {
        this.unsettledStart = Math.min(newText.length, this.unsettledStart);
        this.unsettledEnd = this.unsettledStart;
      }
      this.text = newText;
      return;
    }

    const delta = newText.length - oldText.length;
    const diffAt = findFirstDiffIndex(oldText, newText);

    if (diffAt <= this.unsettledStart) {
      const candStart = this.unsettledStart + delta;
      const candEnd = this.unsettledEnd + delta;
      if (
        candStart >= 0 &&
        candEnd <= newText.length &&
        newText.slice(candStart, candEnd) === this.unsettledRaw
      ) {
        this.text = newText;
        this.unsettledStart = candStart;
        this.unsettledEnd = candEnd;
        return;
      }
    } else if (diffAt >= this.unsettledEnd) {
      if (newText.slice(this.unsettledStart, this.unsettledEnd) === this.unsettledRaw) {
        this.text = newText;
        return;
      }
    }

    // Fallback: if an unexpected paste/IME edit altered the unsettled span itself,
    // gracefully detach the unsettled marker rather than corrupting user text.
    this.text = newText;
    const anchor = Math.max(0, Math.min(newText.length, newCursorPos ?? newText.length));
    this.unsettledStart = anchor;
    this.unsettledEnd = anchor;
    this.unsettledRaw = "";
  }
}

function findFirstDiffIndex(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function adjustSelectionForRangeEdit(
  sel: SelectionRange,
  rangeStart: number,
  oldRangeEnd: number,
  delta: number,
): SelectionRange {
  const mapPos = (pos: number): number => {
    if (pos <= rangeStart) return pos; // User editing before dictation anchor: keep cursor untouched!
    if (pos >= oldRangeEnd) return Math.max(rangeStart, pos + delta); // After range: shift cleanly
    return Math.max(rangeStart, oldRangeEnd + delta); // Inside replaced range: place at end
  };
  return { start: mapPos(sel.start), end: mapPos(sel.end) };
}
