import { TestBed } from '@angular/core/testing';
import sinon from 'sinon';
import { expect } from 'chai';
import $ from 'jquery';
import type JQuery from 'jquery';

import { FormDraftService } from '@mm-services/form-draft.service';
import { SessionService } from '@mm-services/session.service';

describe('FormDraftService (Satoru persistent form drafts)', () => {
  let service: FormDraftService;
  let clock: sinon.SinonFakeTimers;
  let $wrapper: JQuery<HTMLElement>;
  let userName: string;

  const context = (overrides: Record<string, any> = {}) => ({
    formConfig: { type: 'report', doc: { internalId: 'stage1_screening', _rev: '3-abc' } },
    instanceData: { source: 'contact', contact: { _id: 'patient-1' } },
    ...overrides,
  });

  const fakeForm = (xml = '<data><q>1</q></data>') => ({
    editStatus: false,
    getDataStr: sinon.stub().returns(xml),
  });

  const stored = () => Object.keys(window.localStorage).filter(k => k.startsWith(FormDraftService.PREFIX));

  beforeEach(() => {
    stored().forEach(k => window.localStorage.removeItem(k));
    clock = sinon.useFakeTimers({
      now: new Date('2026-11-21T10:00:00Z').getTime(),
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    userName = 'intern1';
    TestBed.configureTestingModule({
      providers: [{ provide: SessionService, useValue: { userCtx: () => ({ name: userName }) } }],
    });
    service = TestBed.inject(FormDraftService);
    $wrapper = $<HTMLElement>('<div><form></form></div>');
  });

  afterEach(() => {
    service.stop();
    clock.restore();
    sinon.restore();
    stored().forEach(k => window.localStorage.removeItem(k));
  });

  describe('keyFor', () => {
    it('keys by user, form and contact', () => {
      expect(service.keyFor(context())).to.equal('satoru-form-draft:intern1:stage1_screening:contact-patient-1');
    });

    it('keys an edited report by its saved XML', () => {
      const key = service.keyFor(context({ instanceData: '<data><a>1</a></data>' }));
      expect(key).to.match(/^satoru-form-draft:intern1:stage1_screening:edit-[0-9a-z]+$/);
      expect(service.keyFor(context({ instanceData: '<data><a>2</a></data>' }))).to.not.equal(key);
    });

    it('keys tasks too, but never contact or training-card forms', () => {
      const task = context({ formConfig: { type: 'task', doc: { internalId: 'f' } } });
      expect(service.keyFor(task)).to.contain(':f:');
      const contactForm = context({ formConfig: { type: 'contact', doc: { internalId: 'p' } } });
      expect(service.keyFor(contactForm)).to.equal(undefined);
      const training = context({ formConfig: { type: 'training-card', doc: { internalId: 't' } } });
      expect(service.keyFor(training)).to.equal(undefined);
    });

    it('never mixes up two users on a shared phone', () => {
      const first = service.keyFor(context());
      userName = 'intern2';
      expect(service.keyFor(context())).to.not.equal(first);
    });
  });

  describe('watch / load', () => {
    it('does not draft an untouched form (calculations firing on load)', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      $wrapper.trigger('xforms-value-changed');
      clock.tick(FormDraftService.SAVE_DELAY_MS + 10);
      expect(stored()).to.deep.equal([]);
      expect(service.load(context())).to.equal(undefined);
    });

    it('saves the answers shortly after the user changes something', () => {
      const form = fakeForm('<data><consent>yes</consent></data>');
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      $wrapper.trigger('xforms-value-changed');
      expect(stored()).to.deep.equal([]); // debounced
      clock.tick(FormDraftService.SAVE_DELAY_MS + 10);
      const draft = service.load(context());
      expect(draft?.xml).to.equal('<data><consent>yes</consent></data>');
      expect(draft?.formRev).to.equal('3-abc');
    });

    it('saves immediately when the app is hidden (a phone call) — before Android can kill it', () => {
      const form = fakeForm('<data><q>2</q></data>');
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      sinon.stub(document, 'visibilityState').get(() => 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(service.load(context())?.xml).to.equal('<data><q>2</q></data>');
    });

    it('commits text that is still being typed when the app is hidden', () => {
      const form = fakeForm();
      const $input = $<HTMLElement>('<input type="text">');
      $wrapper.find('form').append($input);
      $wrapper.appendTo(document.body);
      // Enketo records typed text on change; emulate that
      $input.on('change', () => {
        form.editStatus = true;
        form.getDataStr.returns('<data><code>typed</code></data>');
      });
      service.watch(context(), form, $wrapper);
      ($input[0] as HTMLInputElement).focus();
      ($input[0] as HTMLInputElement).value = 'typed';

      window.dispatchEvent(new Event('pagehide'));

      expect(service.load(context())?.xml).to.equal('<data><code>typed</code></data>');
      $wrapper.remove();
    });

    it('saves immediately on pagehide', () => {
      const form = fakeForm('<data><q>3</q></data>');
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      expect(service.load(context())?.xml).to.equal('<data><q>3</q></data>');
    });

    it('keeps the draft when drafting stops without a submit (the app was killed)', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      service.stop();
      expect(service.load(context())).to.not.equal(undefined);
    });

    it('drops a draft older than 7 days', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      clock.tick(FormDraftService.MAX_AGE_MS + 1000);
      expect(service.load(context())).to.equal(undefined);
      expect(stored()).to.deep.equal([]);
    });

    it('drops a draft when the form was republished since', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      const republished = context({
        formConfig: { type: 'report', doc: { internalId: 'stage1_screening', _rev: '4-new' } },
      });
      expect(service.load(republished)).to.equal(undefined);
    });

    it('ignores a corrupt draft', () => {
      window.localStorage.setItem(service.keyFor(context())!, '{not json');
      expect(service.load(context())).to.equal(undefined);
    });

    it('stops listening after stop()', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      service.stop();
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      $wrapper.trigger('xforms-value-changed');
      clock.tick(FormDraftService.SAVE_DELAY_MS + 10);
      expect(stored()).to.deep.equal([]);
    });
  });

  describe('discard', () => {
    it('deletes the draft of the watched form (after submit / leaving on purpose)', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      service.discard(form);
      expect(stored()).to.deep.equal([]);
    });

    it('does not delete when asked about a different form', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      service.discard(fakeForm());
      expect(stored()).to.have.length(1);
    });

    it('discardFor deletes a stored draft by context', () => {
      const form = fakeForm();
      service.watch(context(), form, $wrapper);
      form.editStatus = true;
      window.dispatchEvent(new Event('pagehide'));
      service.stop();
      service.discardFor(context());
      expect(stored()).to.deep.equal([]);
    });
  });

  describe('purgeExpired', () => {
    it('removes expired and corrupt drafts, keeps fresh ones and other keys', () => {
      const fresh = `${FormDraftService.PREFIX}u:f:new`;
      window.localStorage.setItem(fresh, JSON.stringify({ xml: 'x', savedAt: Date.now() }));
      window.localStorage.setItem(`${FormDraftService.PREFIX}u:g:new`,
        JSON.stringify({ xml: 'x', savedAt: Date.now() - FormDraftService.MAX_AGE_MS - 1 }));
      window.localStorage.setItem(`${FormDraftService.PREFIX}u:h:new`, 'broken');
      window.localStorage.setItem('unrelated-key', 'keep');
      service.purgeExpired();
      expect(stored()).to.deep.equal([fresh]);
      expect(window.localStorage.getItem('unrelated-key')).to.equal('keep');
      window.localStorage.removeItem('unrelated-key');
    });
  });
});
