/**
 * Unified Pointer, Mouse Wheel & Touch Gesture Controller for the Spectrogram Canvas.
 * Supports:
 * - Single-pointer horizontal drag to scrub time (mouse & 1-finger touch)
 * - Hover / tap-and-move synchronized crosshair readout
 * - Mouse wheel & 2-finger horizontal pinch to zoom sliding window duration
 */

export class CanvasInteractionController {
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.element Interactive overlay canvas
   * @param {() => object} opts.getLayout
   * @param {() => number} opts.getViewDuration
   * @param {() => number} opts.getCurrentTime
   * @param {() => boolean} opts.isRecording
   * @param {(timeSec: number) => void} opts.onScrub
   * @param {(newViewDuration: number) => void} opts.onZoomViewDuration
   * @param {(crosshair: {active: boolean, x: number, y: number}) => void} opts.onCrosshair
   */
  constructor({
    element,
    getLayout,
    getViewDuration,
    getViewWindow,
    getCurrentTime,
    isRecording,
    onScrub,
    onZoomViewDuration,
    onCrosshair,
  }) {
    this.el = element;
    this.getLayout = getLayout;
    this.getViewDuration = getViewDuration;
    this.getViewWindow = getViewWindow;
    this.getCurrentTime = getCurrentTime;
    this.isRecording = isRecording;
    this.onScrub = onScrub;
    this.onZoomViewDuration = onZoomViewDuration;
    this.onCrosshair = onCrosshair;

    this.activePointers = new Map();
    this.dragState = null;
    this.pinchState = null;

    this._bindEvents();
  }

  _getLocalPos(e) {
    const rect = this.el.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  _bindEvents() {
    const el = this.el;

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      el.setPointerCapture(e.pointerId);
      const pos = this._getLocalPos(e);
      this.activePointers.set(e.pointerId, pos);

      if (this.activePointers.size === 2) {
        // Begin 2-finger pinch zoom
        const pts = Array.from(this.activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.pinchState = {
          startDist: Math.max(10, dist),
          startViewDur: this.getViewDuration(),
        };
        this.dragState = null;
        this.onCrosshair({ active: false, x: 0, y: 0 });
      } else if (this.activePointers.size === 1) {
        this.dragState = {
          pointerId: e.pointerId,
          startX: pos.x,
          startY: pos.y,
          startTime: this.getCurrentTime(),
          moved: false,
          pointerType: e.pointerType,
        };
        if (e.pointerType !== 'mouse') {
          this.onCrosshair({ active: true, x: pos.x, y: pos.y });
        }
      }
    });

    el.addEventListener('pointermove', (e) => {
      const pos = this._getLocalPos(e);

      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, pos);
      }

      // Handle 2-finger pinch zoom
      if (this.pinchState && this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const scale = this.pinchState.startDist / dist;
        const nextDur = Math.max(0.5, Math.min(60, this.pinchState.startViewDur * scale));
        this.onZoomViewDuration(nextDur);
        return;
      }

      // Handle single-pointer drag scrubbing
      if (this.dragState && this.dragState.pointerId === e.pointerId) {
        const dx = pos.x - this.dragState.startX;
        const dy = pos.y - this.dragState.startY;
        if (!this.dragState.moved && Math.hypot(dx, dy) > 4) {
          this.dragState.moved = true;
        }
        if (this.dragState.moved && !this.isRecording()) {
          const layout = this.getLayout();
          const plotX = layout ? layout.plotX : 0;
          const plotW = Math.max(1, layout ? layout.plotW : el.clientWidth);
          const win = this.getViewWindow ? this.getViewWindow() : null;
          if (win && win.isPinnedFull) {
            // Whole signal fits on screen: drag moves playhead directly under pointer
            const u = Math.max(0, Math.min(1, (pos.x - plotX) / plotW));
            this.onScrub(win.tStart + u * (win.tEnd - win.tStart));
          } else {
            const span = win ? Math.max(0.1, win.tEnd - win.tStart) : this.getViewDuration();
            const dt = -(dx / plotW) * span;
            this.onScrub(this.dragState.startTime + dt);
          }
        }
        this.onCrosshair({ active: true, x: pos.x, y: pos.y });
        return;
      }

      // Desktop hover crosshair
      if (e.pointerType === 'mouse') {
        this.onCrosshair({ active: true, x: pos.x, y: pos.y });
      }
    });

    const endPointer = (e) => {
      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.delete(e.pointerId);
      }
      if (this.activePointers.size < 2) {
        this.pinchState = null;
      }
      if (this.dragState && this.dragState.pointerId === e.pointerId) {
        if (!this.dragState.moved && !this.isRecording()) {
          const pos = this._getLocalPos(e);
          const layout = this.getLayout();
          const win = this.getViewWindow ? this.getViewWindow() : null;
          if (layout && win && pos.x >= layout.plotX && pos.x <= layout.plotX + layout.plotW) {
            // Click-to-seek directly to the clicked timestamp
            const u = (pos.x - layout.plotX) / layout.plotW;
            this.onScrub(win.tStart + u * (win.tEnd - win.tStart));
          }
          if (this.dragState.pointerType !== 'mouse') {
            this.onCrosshair({ active: true, x: pos.x, y: pos.y });
          }
        }
        this.dragState = null;
      }
    };

    el.addEventListener('pointerup', endPointer);
    el.addEventListener('pointercancel', endPointer);

    el.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && !this.dragState) {
        this.onCrosshair({ active: false, x: 0, y: 0 });
      }
    });

    // Mouse wheel: zoom sliding window duration (or horizontal trackpad scroll scrubs time)
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.4 && !this.isRecording()) {
          const layout = this.getLayout();
          const plotW = Math.max(1, layout ? layout.plotW : el.clientWidth);
          const dt = (e.deltaX / plotW) * this.getViewDuration() * 0.6;
          this.onScrub(this.getCurrentTime() + dt);
        } else {
          const factor = e.deltaY > 0 ? 1.12 : 0.89;
          const nextDur = Math.max(0.5, Math.min(60, this.getViewDuration() * factor));
          this.onZoomViewDuration(nextDur);
        }
      },
      { passive: false }
    );
  }
}
