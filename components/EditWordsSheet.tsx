import React, { useState } from 'react';
import Glyph from './Glyph';
import { FirebaseService } from '../services/firebaseService';
import { useBackToClose } from '../services/overlayStack';
import { track } from '../services/analytics';
import { CommunityPost } from '../types';

const LATIN = /^[A-Z][a-z]+ [a-z]+/;
const PLACEHOLDER = /^(unknown|nature|unidentified|observation|captured|uploaded|manual observation|video recording|audio recording)/i;

/** The author changes a shared sighting's name, scientific name or note. */
const EditWordsSheet: React.FC<{
  post: CommunityPost;
  /** Which capture's name (sightings with several) */
  item: number;
  onClose: () => void;
  onSaved: (updates: Partial<CommunityPost>) => void;
}> = ({ post, item, onClose, onSaved }) => {
  const { close } = useBackToClose(true, onClose);
  const labels = ((post.items?.[item] || post).labels || []).map(l => String(l || '').trim());
  const was = {
    name: labels[0] && !PLACEHOLDER.test(labels[0]) ? labels[0] : '',
    latin: labels[1] && LATIN.test(labels[1]) ? labels[1] : '',
    caption: post.caption || '',
  };
  const [name, setName] = useState(was.name);
  const [latin, setLatin] = useState(was.latin);
  const [caption, setCaption] = useState(was.caption);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const many = (post.items?.length || 0) > 1;

  // A different animal has a different Latin name: the old one doesn't stay behind by accident
  const rename = (v: string) => { if (latin === was.latin && was.latin && v.trim() !== was.name) setLatin(''); setName(v); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const words = {
      ...(name.trim() && name.trim() !== was.name ? { name: name.trim() } : {}),
      ...(latin.trim() !== was.latin ? { latin: latin.trim() } : {}),
      ...(caption.trim() !== was.caption.trim() ? { caption: caption.trim() } : {}),
    };
    if (!Object.keys(words).length) { close(); return; }
    setBusy(true); setError('');
    try {
      const updates = await FirebaseService.updateWords(post.id, { item, ...words });
      track('post_words_edited', { name: 'name' in words, note: 'caption' in words });
      onSaved(updates);
      close();
    } catch (err: any) {
      setError(navigator.onLine === false ? "You're offline. Your words are still here; save again when you're back." : err?.message || 'Could not save your words just now. Please try again.');
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[260] flex items-end sm:items-center justify-center animate-fade-in motion-reduce:animate-none" role="dialog" aria-modal="true" aria-labelledby="words-title">
      <div className="absolute inset-0 ng-scrim" onClick={close} aria-hidden="true" />
      <div className="relative w-full sm:max-w-md ng-sheet px-6 pt-5 max-h-[88dvh] overflow-y-auto pb-[calc(env(safe-area-inset-bottom)+1.5rem)] animate-slide-up motion-reduce:animate-none text-stone-900">
        <div className="flex items-center justify-between mb-4">
          <h2 id="words-title" className="ng-subtitle">Edit name and note</h2>
          <button type="button" onClick={close} aria-label="Close" className="ng-icon-button -mr-2"><Glyph name="close" size={24} /></button>
        </div>
        <form onSubmit={save} className="flex flex-col gap-5">
          <label className="block">
            <span className="block ng-label mb-2">{many ? 'Name of this capture' : 'What did you see?'}</span>
            <input autoFocus value={name} onChange={e => rename(e.target.value)} maxLength={80} placeholder="e.g. Indian peafowl" className="ng-field w-full px-4 py-3" />
          </label>
          <label className="block">
            <span className="block ng-label mb-2">Scientific name</span>
            <input value={latin} onChange={e => setLatin(e.target.value)} maxLength={80} placeholder="If you know it" autoCapitalize="off" className="ng-field w-full px-4 py-3 font-display italic placeholder:not-italic" />
          </label>
          <label className="block">
            <span className="block ng-label mb-2">Your note</span>
            <textarea value={caption} onChange={e => setCaption(e.target.value)} maxLength={2200} rows={4} className="ng-field w-full px-4 py-3 resize-none leading-[1.6]" />
          </label>
          {error && <p role="alert" className="text-sm text-red-800 border-l-2 border-red-700 pl-3 py-1">{error}</p>}
          <button type="submit" disabled={busy} className="ng-button-primary w-full">{busy ? 'Saving…' : 'Save'}</button>
        </form>
      </div>
    </div>
  );
};

export default EditWordsSheet;
