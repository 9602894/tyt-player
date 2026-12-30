import { describe, expect, it } from 'vitest';
import { ModalPictureGate } from '../src/shared/modalGate';

// User 2026-12-30 15:53: playing, click 添加/打开文件, the native
// picture popup sits in front of the dialog and it cannot be
// operated. Gate ordering: hide before modal, restore after,
// on every exit path, without disturbing playback state.
describe('modal picture gate (dialog not covered by picture)', () => {
  it('dialog while playing: hide on open, show on close (cancel/choose/Esc all endDialog)', () => {
    const g = new ModalPictureGate();
    expect(g.beginDialog(true)).toBe('hide');
    expect(g.isOpen).toBe(true);
    expect(g.endDialog(true)).toBe('show');
    expect(g.isOpen).toBe(false);
    expect(g.hidForModal).toBe(false);
  });
  it('dialog while not playing / audio-only / error: nothing to hide, nothing restored', () => {
    const g = new ModalPictureGate();
    expect(g.beginDialog(false)).toBe('none');
    expect(g.endDialog(false)).toBe('none');
  });
  it('started during modal: picture held hidden, restored at close', () => {
    const g = new ModalPictureGate();
    // Opened while still loading (canHide=false), playback starts
    // behind the dialog: started must not show over the modal.
    expect(g.beginDialog(false)).toBe('none');
    g.noteStartedDuringModal();
    expect(g.hidForModal).toBe(true);
    expect(g.endDialog(true)).toBe('show');
  });
  it('error/ended during modal: no restore show over the error box', () => {
    const g = new ModalPictureGate();
    expect(g.beginDialog(true)).toBe('hide');
    expect(g.endDialog(false)).toBe('none'); // canShow=false
    expect(g.hidForModal).toBe(false);
  });
  it('nested dialogs hide once, restore only after the last closes', () => {
    const g = new ModalPictureGate();
    expect(g.beginDialog(true)).toBe('hide');
    expect(g.beginDialog(true)).toBe('none');
    expect(g.endDialog(true)).toBe('none');
    expect(g.isOpen).toBe(true);
    expect(g.endDialog(true)).toBe('show');
  });
  it('renderer modal (打开网址/关于) hide/restore, idempotent repeats', () => {
    const g = new ModalPictureGate();
    expect(g.setRendererModal(true, true, true)).toBe('hide');
    expect(g.setRendererModal(true, true, true)).toBe('none');
    expect(g.setRendererModal(false, true, true)).toBe('show');
    expect(g.setRendererModal(false, true, true)).toBe('none');
  });
  it('dialog + renderer modal overlap: restore only when both closed', () => {
    const g = new ModalPictureGate();
    expect(g.setRendererModal(true, true, true)).toBe('hide');
    expect(g.beginDialog(true)).toBe('none');
    expect(g.setRendererModal(false, true, true)).toBe('none');
    expect(g.endDialog(true)).toBe('show');
  });
  it('stop during modal clears the owed restore', () => {
    const g = new ModalPictureGate();
    expect(g.beginDialog(true)).toBe('hide');
    g.reset();
    expect(g.endDialog(true)).toBe('none');
  });
  it('unbalanced endDialog never goes negative or shows spuriously', () => {
    const g = new ModalPictureGate();
    expect(g.endDialog(true)).toBe('none');
    expect(g.isOpen).toBe(false);
    expect(g.beginDialog(true)).toBe('hide');
    expect(g.endDialog(true)).toBe('show');
  });
});
