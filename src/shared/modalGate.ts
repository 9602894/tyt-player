// Modal picture gate: the native picture is an owned popup ABOVE
// the Electron window, so any modal opened while playing (system
// file/folder/subtitle dialog, 打开网址, 设置/关于) renders UNDER
// the video -- the user sees the picture on top of the dialog and
// cannot operate it (user 2026-12-30 15:53: 播放时点添加文件,
// 画面在弹出的界面前, 无法操作). The gate tracks modal depth
// (system dialogs) + renderer modal state and decides when the
// controller must hide the picture and when it owes a restore.
// Pure logic so the ordering is unit-testable; the controller
// supplies canHide/canShow from playback state (started, not
// audio-only, no error) and performs the actual hide/show.
export type PictureAction = 'hide' | 'show' | 'none';

export class ModalPictureGate {
  private dialogDepth = 0;
  private rendererModal = false;
  // We hid the picture for a modal and owe a restore when the
  // last modal closes (if playback still wants it shown then).
  private hidPicture = false;

  get isOpen(): boolean { return this.dialogDepth > 0 || this.rendererModal; }
  get hidForModal(): boolean { return this.hidPicture; }

  private maybeHide(canHide: boolean): PictureAction {
    if (this.isOpen && canHide && !this.hidPicture) {
      this.hidPicture = true;
      return 'hide';
    }
    return 'none';
  }
  private maybeRestore(canShow: boolean): PictureAction {
    if (!this.isOpen && this.hidPicture) {
      this.hidPicture = false;
      return canShow ? 'show' : 'none';
    }
    return 'none';
  }

  // System dialog (open file/folder/subtitle). Depth-counted so
  // overlapping entries hide once and restore only at the end.
  beginDialog(canHide: boolean): PictureAction {
    this.dialogDepth += 1;
    return this.maybeHide(canHide);
  }
  endDialog(canShow: boolean): PictureAction {
    this.dialogDepth = Math.max(0, this.dialogDepth - 1);
    return this.maybeRestore(canShow);
  }
  // Renderer modal (打开网址 / 设置/关于): boolean state, every
  // close path (mask click, cancel, Enter, close button) funnels
  // through the same state change, so restore cannot be missed.
  setRendererModal(open: boolean, canHide: boolean, canShow: boolean): PictureAction {
    if (open === this.rendererModal) return 'none';
    this.rendererModal = open;
    return open ? this.maybeHide(canHide) : this.maybeRestore(canShow);
  }
  // Playback started (or seek-reopened) while a modal is open:
  // the started callback must NOT show the picture over the
  // modal; mark the restore as owed instead.
  noteStartedDuringModal(): void {
    if (this.isOpen) this.hidPicture = true;
  }
  // Stop/dispose: picture is hidden by the stop itself, no
  // restore is owed when the modal later closes.
  reset(): void { this.hidPicture = false; }
}
