interface MobileNavScrollOptions {
  topZone: number;
  hideDistance: number;
  showDistance: number;
  /**
   * Whether a reverse scroll outside `topZone` reveals the chrome. Defaults to
   * `true` for top-anchored document pages; bottom-anchored chat threads pass
   * `false` so the overlaid composer and nav never rise back up over text
   * while the reader scrolls down through earlier messages.
   */
  revealOnReverse?: boolean;
}

/** Accumulate deliberate scrolling, independent of scroll-event frequency. */
export class MobileNavScrollTracker {
  visible = true;
  private direction = 0;
  private distance = 0;

  constructor(
    private options: MobileNavScrollOptions,
    private lastTop: number,
    private lastMaxTop: number,
  ) {}

  update(scrollTop: number, maxTop: number): boolean {
    // Safari rubber-banding must not count as a change in scroll direction.
    const top = Math.max(0, Math.min(scrollTop, maxTop));
    const delta = top - Math.max(this.lastTop, this.options.topZone);
    const boundsChanged = maxTop !== this.lastMaxTop;
    this.lastTop = top;
    this.lastMaxTop = maxTop;

    if (top <= this.options.topZone) {
      this.visible = true;
      this.direction = 0;
      this.distance = 0;
    } else if (boundsChanged) {
      // Content loading or the keyboard resizing the viewport is not a swipe.
      this.direction = 0;
      this.distance = 0;
    } else if (delta !== 0) {
      const direction = Math.sign(delta);
      if (direction !== this.direction) this.distance = 0;
      this.direction = direction;
      this.distance += Math.abs(delta);
      if (direction > 0) {
        if (this.distance >= this.options.hideDistance) {
          this.visible = false;
          this.distance = 0;
        }
      } else if (this.options.revealOnReverse !== false && this.distance >= this.options.showDistance) {
        this.visible = true;
        this.distance = 0;
      }
    }

    return this.visible;
  }
}
