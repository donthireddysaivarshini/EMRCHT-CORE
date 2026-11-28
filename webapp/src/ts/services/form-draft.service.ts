import { Injectable } from '@angular/core';
import type JQuery from 'jquery';

import { SessionService } from '@mm-services/session.service';

/**
 * Satoru: persistent form drafts.
 *
 * Field staff lose every answer when the app is closed mid-form — most often
 * when a phone call comes in and Android kills the app in the background.
 * This service keeps a draft of the form being filled in on the device:
 *
 *  - saved after every answer the user changes (debounced) and immediately
 *    when the app is hidden / the page is being unloaded, which is the last
 *    moment JavaScript runs before Android kills the app;
 *  - restored the next time the same user opens the same form for the same
 *    contact (or edits the same report);
 *  - cleared when the form is submitted or deliberately left, and after
 *    MAX_AGE_MS.
 *
 * Drafts live in localStorage on purpose: writes are synchronous, so a save
 * from `visibilitychange`/`pagehide` completes before the process can die.
 * They never replicate to the server. Keys include the username so phones
 * shared between users never show one user's draft to another.
 */

export interface FormDraft {
  xml: string;
  savedAt: number;
  formRev?: string;
}

interface DraftContext {
  readonly formConfig: { type?: string; doc: { internalId?: string; _id?: string; _rev?: string } };
  readonly instanceData?: string | Record<string, any>;
}

interface WatchedForm {
  key: string;
  formRev?: string;
  form: any;
  cleanup: () => void;
}

@Injectable({
  providedIn: 'root'
})
export class FormDraftService {
  static readonly PREFIX = 'satoru-form-draft:';
  static readonly MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  static readonly SAVE_DELAY_MS = 800;
  /** Form types whose answers are drafted (contact and training forms are not). */
  private static readonly DRAFTED_TYPES = new Set(['report', 'task']);

  private watched?: WatchedForm;

  constructor(private sessionService: SessionService) {
    this.purgeExpired();
  }

  private storage(): Storage | undefined {
    try {
      return window.localStorage;
    } catch {
      return undefined;
    }
  }

  private static hash(text: string) {
    // small stable string hash — only used to keep keys short
    const MOD = 2147483647;
    let h = 5381;
    for (let i = 0; i < text.length; i++) {
      h = (h * 33 + text.charCodeAt(i)) % MOD;
    }
    return h.toString(36);
  }

  /** Storage key for this user + form + target, or undefined if the form is not drafted. */
  keyFor(context: DraftContext): string | undefined {
    const type = context.formConfig?.type ?? 'report';
    const formId = context.formConfig?.doc?.internalId;
    if (!FormDraftService.DRAFTED_TYPES.has(type) || !formId) {
      return undefined;
    }
    const user = this.sessionService.userCtx()?.name ?? 'unknown';
    const data = context.instanceData;
    let target = 'new';
    if (typeof data === 'string') {
      // editing an existing report: its saved XML identifies it
      target = 'edit-' + FormDraftService.hash(data);
    } else if (data && typeof data === 'object') {
      const contactId = data.contact?._id ?? data.contact?.id;
      target = contactId ? 'contact-' + contactId : 'data-' + FormDraftService.hash(JSON.stringify(data));
    }
    return `${FormDraftService.PREFIX}${user}:${formId}:${target}`;
  }

  /** The saved draft for this form context, if one is usable. */
  load(context: DraftContext): FormDraft | undefined {
    const key = this.keyFor(context);
    const store = this.storage();
    if (!key || !store) {
      return undefined;
    }
    let draft: FormDraft | undefined;
    try {
      const raw = store.getItem(key);
      draft = raw ? JSON.parse(raw) : undefined;
    } catch {
      draft = undefined;
    }
    if (!draft || typeof draft.xml !== 'string' || !draft.xml) {
      return undefined;
    }
    const tooOld = Date.now() - (draft.savedAt || 0) > FormDraftService.MAX_AGE_MS;
    // A form that was republished since the draft was made may not fit it.
    const formChanged = draft.formRev && context.formConfig.doc._rev && draft.formRev !== context.formConfig.doc._rev;
    if (tooOld || formChanged) {
      this.remove(key);
      return undefined;
    }
    return draft;
  }

  private write(key: string, xml: string, formRev?: string) {
    const draft: FormDraft = { xml, savedAt: Date.now(), formRev };
    try {
      this.storage()?.setItem(key, JSON.stringify(draft));
    } catch (e) {
      // storage full or blocked: drafting is best effort, never break the form
      console.warn('Could not save form draft', e);
    }
  }

  private remove(key: string) {
    try {
      this.storage()?.removeItem(key);
    } catch {
      // ignore
    }
  }

  /**
   * Start drafting the rendered form. Saves only after the user has changed
   * something (Enketo's editStatus), so calculations firing on load never
   * create a "draft" of an untouched form.
   */
  watch(context: DraftContext, form: any, $wrapper: JQuery) {
    this.stop();
    const key = this.keyFor(context);
    if (!key || !form) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const saveNow = () => {
      clearTimeout(timer);
      timer = undefined;
      if (this.watched?.form !== form || !form.editStatus) {
        return;
      }
      try {
        this.write(key, form.getDataStr(), context.formConfig.doc._rev);
      } catch (e) {
        console.warn('Could not read form data for draft', e);
      }
    };
    const saveSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(saveNow, FormDraftService.SAVE_DELAY_MS);
    };
    // Enketo only records typed text on `change` (when the box loses focus).
    // A phone call hides the app without that happening, so commit whatever
    // is being typed before saving.
    const commitTyping = () => {
      const active = document.activeElement as HTMLElement | null;
      if (active && $wrapper[0]?.contains(active) && /^(INPUT|TEXTAREA)$/.test(active.tagName)) {
        active.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    const saveOnLeave = () => {
      commitTyping();
      saveNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        saveOnLeave();
      }
    };

    $wrapper.on('xforms-value-changed.satoruDraft edited.satoruDraft', saveSoon);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', saveOnLeave);
    window.addEventListener('beforeunload', saveOnLeave);

    this.watched = {
      key,
      formRev: context.formConfig.doc._rev,
      form,
      cleanup: () => {
        clearTimeout(timer);
        $wrapper.off('.satoruDraft');
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', saveOnLeave);
        window.removeEventListener('beforeunload', saveOnLeave);
      },
    };
  }

  /** Stop drafting without deleting the stored draft. */
  stop() {
    this.watched?.cleanup();
    this.watched = undefined;
  }

  /** Delete the draft of the form being drafted (after submit, or when the user leaves the form). */
  discard(form?: any) {
    if (!this.watched || (form && this.watched.form !== form)) {
      return;
    }
    const key = this.watched.key;
    this.stop();
    this.remove(key);
  }

  /** Delete a context's stored draft (used by "Start over"). */
  discardFor(context: DraftContext) {
    const key = this.keyFor(context);
    if (key) {
      this.remove(key);
    }
  }

  purgeExpired(now = Date.now()) {
    const store = this.storage();
    if (!store) {
      return;
    }
    try {
      const keys: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key?.startsWith(FormDraftService.PREFIX)) {
          keys.push(key);
        }
      }
      for (const key of keys) {
        try {
          const draft = JSON.parse(store.getItem(key) || '{}');
          if (!draft.savedAt || now - draft.savedAt > FormDraftService.MAX_AGE_MS) {
            store.removeItem(key);
          }
        } catch {
          store.removeItem(key);
        }
      }
    } catch {
      // ignore
    }
  }
}
