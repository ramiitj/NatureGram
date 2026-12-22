
import { getShareUrl, coarsenCoordinate } from '../utils';
import { PressingLoader } from './SkeletonPost';
import { FungiWarning, isFungiPost } from './AiBadge';
import { WonderBurst } from './Wonder';
import { track } from '../services/analytics';
import React, { useState, useEffect, useRef } from 'react';
import { Snapshot, UserMode } from '../types.ts';
import { FirebaseService, PublishError } from '../services/firebaseService.ts';
import { useMyMonth } from '../services/monthly.ts';
import { rotateImageBlob } from '../services/imageUtils.ts';
import { GenAiService } from '../services/genAiService.ts';
import { GeminiLiveService } from '../services/geminiLiveService.ts';
import AuthModal from './AuthModal.tsx';
import { motion, useReducedMotion } from 'motion/react';
import Glyph from './Glyph';
import SpecimenPlate, { PlateData, PlateStamp } from './SpecimenPlate';
import { sharePlate } from '../services/plateImage';
import { groupOf, seasonOf } from '../services/lifeList';
import { answersChallenge, carriesChallengeTag } from '../services/challenge';
import { getDailyTheme } from '../constants/naturalists';
import { getNaturalistExtra } from '../constants/naturalistExtras';
import { useBackToClose } from '../services/overlayStack';
import { watchTeen } from '../services/guardian';
import { withUploads, throwIfStopped, UploadStopped } from '../services/uploads';

interface PostSessionViewProps {
  snapshots: Snapshot[];
  summary: string;
  userMode: UserMode;
  onClose: () => void;
  onViewFeed: (shared: boolean) => void;
  onSaveDraft: () => void;
  onCaptureMore?: () => void;
  onPublished?: () => void;
  onRequireAccount?: (reason: string, then?: () => void) => void;
  onUpdateSnapshots?: (snaps: Snapshot[]) => void;
  geminiServiceRef: React.MutableRefObject<GeminiLiveService | null>;
  updateSnapshot: (id: string, updates: Partial<Snapshot>) => void;
  pendingSnapshotIdRef: React.MutableRefObject<string | null>;
  /** Species already on the explorer's life list (common names); merged with a fresh read at publish. */
  knownSpecies?: string[];
}

/** Lines the app writes when a session ends on its own; they are not the guide's notes. */
const SYSTEM_SUMMARY = /^(exploration concluded|we closed the notebook on a good walk|session ended|unfinished (expedition|sighting)|that's today's live time|the lens (closed|rested)|the guide (rested|stopped)|that('s| is) the end of this talk)/i;
const guideNotesOf = (summary?: string) => {
  const t = (summary || '').trim();
  return t && !SYSTEM_SUMMARY.test(t) ? t : '';
};
const shortDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

/** The guide's confidence, said in words. */
const confidenceWords = (c?: string | null) =>
  c === 'high' ? 'quite sure' : c === 'medium' ? 'fairly sure' : c === 'low' ? 'not sure' : '';
/** A candidate name's confidence, in the Lens's words. */
const candidateWords = (c?: string | null) => c === 'high' ? 'probably' : c === 'medium' ? 'could be' : 'not sure';
/** Labels a capture carries before (or without) a name; never shown or shared as a name. */
const PLACEHOLDER_NAME = /^(unknown|nature|unidentified|observation|captured|uploaded|sighting|manual observation|audio recording|video recording|uploaded discovery)$/i;
const PROCESSING = "Processing...";
/** How long the explorer waits for the guide before they may name it themselves */
const GUIDE_WAIT_MS = 20_000;

const ordinal = (n: number) => { const v = n % 100; const suf = (v >= 11 && v <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] || 'th'; return `${n}${suf}`; };
/** A line that marks how far the explorer has come, with the round numbers called out. */
const lifeListMilestone = (total: number, added: number) => {
  if (total === 1) return 'Your first species. Every naturalist\'s list starts with one.';
  const crossed = [5, 10, 25, 50, 100, 250, 500, 1000].find(m => total >= m && total - added < m);
  if (crossed) return total === crossed ? `Your ${ordinal(total)} species. A milestone worth a pause.` : `That makes ${total} species on your life list. You've passed ${crossed}.`;
  return `That makes ${total} species on your life list.`;
};

/** The photos kept with a capture. A combined picture sighting lists its own main picture first. */
const extraPhotos = (s: Snapshot) => (s.associatedImages || []).slice(s.type === 'image' ? 1 : 0);

const PostSessionView: React.FC<PostSessionViewProps> = ({ snapshots: initialSnapshots, summary, userMode, onClose, onViewFeed, onSaveDraft, onCaptureMore, onPublished, onRequireAccount, onUpdateSnapshots, geminiServiceRef, updateSnapshot, pendingSnapshotIdRef, knownSpecies }) => {
  const reduceMotion = useReducedMotion();
  const theme = getDailyTheme();
  const themeExtra = getNaturalistExtra(theme.id);
  const guideNotes = guideNotesOf(summary);
  const [snapshots, setSnapshots] = useState<Snapshot[]>(initialSnapshots);
  // Every capture is selected by default; explorers deselect what they don't want to share
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set(initialSnapshots.map((_, i) => i)));
  const [caption, setCaption] = useState("");
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [publishError, setPublishError] = useState('');
  // When a capture is held back: the fix to show, and whether the explorer may ask for a review instead
  const [reviewOffer, setReviewOffer] = useState<null | { mode: 'stitch' | 'separate' }>(null);
  const [heldMessage, setHeldMessage] = useState('');
  const { month } = useMyMonth();
  const sharesLeft = month && !month.guest ? month.shares.left : null;
  /** The server refused the note's words: its message, shown by the note, word for word */
  const [captionError, setCaptionError] = useState('');
  // Teen mode: the place is never shown (the server hides it too)
  const [teen, setTeen] = useState(false);
  // Under 18 and not approved yet: everything stays in their own journal (the server makes sure of it)
  const [waiting, setWaiting] = useState(false);
  useEffect(() => watchTeen(s => { setTeen(s.teen); setWaiting(s.teen && !s.approved); if (s.teen && !s.approved) setPostToFeed(false); }), []);
  /** Captures already shared in this review, so trying again never shares them twice */
  const publishedIdsRef = useRef<Set<string>>(new Set());
  const lastCreatedIdRef = useRef<string | null>(null);
  const speciesBeforeRef = useRef<Set<string> | null>(null);
  /** Names and notes the explorer changed by hand; a late answer from the guide never overwrites them */
  const editedLabelsRef = useRef<Set<string>>(new Set());
  const editedInsightRef = useRef<Set<string>>(new Set());
  /** Captures the guide is looking at from here (first look or "Name it again") */
  const [lookingIds, setLookingIds] = useState<Set<string>>(new Set());
  const startedLookRef = useRef<Set<string>>(new Set());
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [newSpecies, setNewSpecies] = useState<string[]>([]);
  const [lifeListTotal, setLifeListTotal] = useState(0);
  const [publishedThumb, setPublishedThumb] = useState<string | null>(null);
  const [plate, setPlate] = useState<PlateData | null>(null);
  const [answeredChallenge, setAnsweredChallenge] = useState(false);
  const [shareNote, setShareNote] = useState('');
  const tagsTouchedRef = useRef(false);
  const [createdPostId, setCreatedPostId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isDone, setIsDone] = useState(false);
  const [currentSnapIndex, setCurrentSnapIndex] = useState(0);
  /** Which of a capture's pictures is open: 0 is the capture itself, then its extra photos */
  const [photoIndex, setPhotoIndex] = useState(0);
  useEffect(() => { setPhotoIndex(0); }, [currentSnapIndex]);
  /** How much has been uploaded (0 to 1) while sharing, and the way to stop it */
  const [uploaded, setUploaded] = useState<number | null>(null);
  const stopRef = useRef<AbortController | null>(null);
  const reviewKeyRef = useRef(Math.random().toString(36).slice(2, 12));

  const [behavior, setBehavior] = useState("");
  const [aiInsight, setAiInsight] = useState("");
  const [labels, setLabels] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);

  const [saveToJournal, setSaveToJournal] = useState(true);
  const [postToFeed, setPostToFeed] = useState(true);
  const [showLocation, setShowLocation] = useState(true);
  // Several captures post as separate sightings unless the explorer combines them
  const [combine, setCombine] = useState(false);

  const isGeneratingCard = false;
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [resolvedArea, setResolvedArea] = useState<string>("");
  const locationResolvedRef = useRef(false);

  const [objectUrls, setObjectUrls] = useState<Record<string, { image?: string; video?: string; audio?: string }>>({});

  useEffect(() => {
    // The guide's answers arrive through the session; the explorer's own edits are kept over them
    setSnapshots(prev => {
      let changed = false;
      const next = initialSnapshots.map(s => {
        const p = prev.find(x => x.id === s.id);
        if (!p) return s;
        const keepLabels = editedLabelsRef.current.has(s.id) && p.labels !== s.labels;
        const keepInsight = editedInsightRef.current.has(s.id) && p.aiInsight !== s.aiInsight;
        if (!keepLabels && !keepInsight) return s;
        changed = true;
        return { ...s, ...(keepLabels ? { labels: p.labels } : {}), ...(keepInsight ? { aiInsight: p.aiInsight } : {}) };
      });
      return changed ? next : initialSnapshots;
    });
  }, [initialSnapshots]);

  // Preview URLs depend only on which media exist, not on text edits (avoids flicker while typing)
  const mediaKey = initialSnapshots.map(s => `${s.id}:${s.blob ? s.blob.size : 0}:${s.videoBlob ? 1 : 0}:${s.audioBlob ? 1 : 0}`).join('|');
  useEffect(() => {
    const newUrls: Record<string, { image?: string; video?: string; audio?: string }> = {};
    initialSnapshots.forEach(snap => {
        newUrls[snap.id] = {};
        if (snap.blob) newUrls[snap.id].image = URL.createObjectURL(snap.blob);
        if (snap.videoBlob) newUrls[snap.id].video = URL.createObjectURL(snap.videoBlob);
        if (snap.audioBlob) newUrls[snap.id].audio = URL.createObjectURL(snap.audioBlob);
    });
    setObjectUrls(newUrls);
    return () => {
        Object.values(newUrls).forEach(urls => {
            if (urls.image) URL.revokeObjectURL(urls.image);
            if (urls.video) URL.revokeObjectURL(urls.video);
            if (urls.audio) URL.revokeObjectURL(urls.audio);
        });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaKey]);

  const [isAnalyzing, setIsAnalyzing] = useState(false);

  /** Write an edit into the current capture so switching captures never loses it. */
  const persistCurrent = (updates: Partial<Snapshot>) => {
      setSnapshots(prev => prev.map((s, i) => i === currentSnapIndex ? { ...s, ...updates } : s));
  };
  const markEdited = (ref: React.MutableRefObject<Set<string>>) => { const id = snapshots[currentSnapIndex]?.id; if (id) ref.current.add(id); };
  const editLabels = (v: string[]) => { markEdited(editedLabelsRef); setLabels(v); persistCurrent({ labels: v }); };
  const editInsight = (v: string) => { markEdited(editedInsightRef); setAiInsight(v); persistCurrent({ aiInsight: v }); };

  /** The guide looks at one capture (again): its answer lands on that capture, whichever is open. */
  const runIdentification = async (given: Snapshot) => {
    const current = { ...given };
    setLookingIds(prev => new Set(prev).add(current.id));
    try {
        // A reopened draft: fetch its files first
        Object.assign(current, await FirebaseService.hydrateSnapshot(given));
        const associatedImages = (extraPhotos(current).map(i => i.blob).filter(Boolean) as Blob[]);
        const mainBlob = current.videoBlob || current.audioBlob || current.blob;
        const where = resolvedArea || (current.location && !/^-?\d/.test(current.location) ? current.location : undefined);

        let result;
        if (associatedImages.length > 0 || (current.type !== 'image' && current.blob)) {
            // The clip or sound and its photos, or several photos, looked at together
            result = await GenAiService.analyzeMultimodal(
                current.videoBlob || current.audioBlob || null,
                [current.blob, ...associatedImages].filter(Boolean) as Blob[],
                where
            );
        } else {
            if (!mainBlob) throw new Error('Nothing for your guide to look at');
            const typeToAnalyze = current.videoBlob ? 'video' : (current.audioBlob ? 'audio' : 'image');
            result = await GenAiService.analyzeMedia(mainBlob, typeToAnalyze, where);
        }

        if (result) {
            editedLabelsRef.current.delete(current.id);
            editedInsightRef.current.delete(current.id);
            if (!tagsTouchedRef.current) setTags((result.hashtags || []).map((h: string) => `#${String(h).replace(/^#/, '')}`));
            if (result.location && !resolvedArea) setResolvedArea(result.location);
            setSnapshots(prev => prev.map(s => s.id === current.id ? {
                ...s,
                aiInsight: result.ecologic,
                labels: result.taxonomy,
                ...(result.location ? { locationArea: result.location } : {}),
                aiProposedLabels: result.taxonomy,
                aiProposedBehavior: result.ecologic,
                aiConfidence: result.confidence,
                aiIdentifications: result.identifications,
                aiFlags: result.flags,
                needsExpertReview: result.needsExpertReview,
                aiSafetyNote: result.safetyNote,
                aiModel: result.model,
                aiPromptVersion: result.promptVersion,
                aiResultId: result.resultId,
                isAnalyzing: false,
                aiError: null,
            } : s));
        }
    } catch (e: any) {
        console.error("Analysis failed", e);
        setSnapshots(prev => prev.map(s => s.id === current.id ? { ...s, aiInsight: s.aiInsight === PROCESSING ? '' : s.aiInsight, isAnalyzing: false, aiError: e?.message || 'Identification unavailable right now' } : s));
    } finally {
        setLookingIds(prev => { const n = new Set(prev); n.delete(current.id); return n; });
    }
  };

  // Keep the parent session in sync (drafts saved from the header include these edits)
  useEffect(() => { onUpdateSnapshots?.(snapshots); }, [snapshots]);

  useEffect(() => {
    const analyzeCurrent = async () => {
        if (snapshots.length === 0 || !snapshots[currentSnapIndex]) return;
        const current = snapshots[currentSnapIndex];

        setBehavior(current.behavior || "");
        setAiInsight(current.aiInsight || "");
        // A placeholder ("Manual Observation") is never shown as the name
        setLabels((current.labels || []).filter((l, i) => !(i === 0 && PLACEHOLDER_NAME.test((l || '').trim()))));

        if (current.isAnalyzing) {
            setIsAnalyzing(true);
            return;
        }

        setIsAnalyzing(false);
        // glossary-ok: matches a stored placeholder from LiveLens
        if (current.aiInsight === PROCESSING || current.aiInsight === "Audio analysis pending..." || current.aiInsight === "Visual record for field study.") {
            if (current.aiInsight === PROCESSING && geminiServiceRef.current?.isConnected() && pendingSnapshotIdRef.current === current.id) {
                setIsAnalyzing(true);
                return; // Let Live API handle it
            }
            if (startedLookRef.current.has(current.id)) return;
            startedLookRef.current.add(current.id);
            runIdentification(current);
        }
    };
    analyzeCurrent();
  }, [currentSnapIndex, snapshots, geminiServiceRef, pendingSnapshotIdRef]);

  useEffect(() => {
      if (geminiServiceRef.current && geminiServiceRef.current.isConnected()) {
          geminiServiceRef.current.updateDelegate({
              onTranscript: (text, isUser) => {
                  if (!isUser && pendingSnapshotIdRef.current) {
                      updateSnapshot(pendingSnapshotIdRef.current, { aiInsight: text });
                      if (snapshots[currentSnapIndex]?.id === pendingSnapshotIdRef.current) {
                          setAiInsight(text);
                      }
                  }
              },
              onTurnComplete: () => {
                  pendingSnapshotIdRef.current = null;
                  setIsAnalyzing(false);
              }
          });
      }
  }, [currentSnapIndex, snapshots, updateSnapshot, geminiServiceRef, pendingSnapshotIdRef]);

  useEffect(() => {
    const resolveLocation = async () => {
        if (snapshots.length === 0 || locationResolvedRef.current) return;
        const current = snapshots[currentSnapIndex];
        if (current?.location && !resolvedArea) {
            const isCoords = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(current.location);
            if (!isCoords) {
                setResolvedArea(current.location);
                locationResolvedRef.current = true;
                return;
            }
            // Only coordinates rounded to about 1 km go to the town lookup. With no town, the place
            // stays empty ("Add a place"): a made-up name would be shared as if it were real.
            locationResolvedRef.current = true;
            try {
                const [lat, lng] = current.location.split(',').map(Number);
                const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${coarsenCoordinate(lat)}&lon=${coarsenCoordinate(lng)}&zoom=10&addressdetails=1`);
                const a = (await res.json())?.address;
                const town = a && (a.city || a.town || a.village || a.county || a.state);
                if (town) setResolvedArea(town);
            } catch { /* no place name: the explorer can add one */ }
        }
    };
    resolveLocation();
  }, [snapshots, currentSnapIndex, resolvedArea]);

  useEffect(() => {
    if (tagsTouchedRef.current) return;
    const newTags = new Set<string>();
    snapshots.forEach((snap, i) => {
        if (!selectedIndices.has(i)) return;
        (snap.labels || []).slice(0, 2).forEach(l => {
            const t = l.replace(/\(.*?\)/g, '').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
            if (t && !/^(unknown|nature|unidentified)/.test(t)) newTags.add(`#${t}`);
        });
        if (snap.isHybrid) newTags.add('#urbanwild');
        if (answersChallenge(theme.id, snap)) newTags.add(themeExtra.challengeTag);
    });
    newTags.add('#naturegram');
    setTags(Array.from(newTags).slice(0, 12));
  }, [snapshots, selectedIndices]);

  const toggleSelection = (idx: number) => {
      const next = new Set(selectedIndices);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      setSelectedIndices(next);
  };

  const handleCopyLink = async () => {
    if (!createdPostId) return;
    const shareUrl = getShareUrl(createdPostId);
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error("Failed to copy link:", e);
    }
  };

  const { close: closeLeave } = useBackToClose(confirmLeave, () => setConfirmLeave(false));

  // Waiting for the guide has an end: after 20 s the explorer may share with a name of their own
  const waitingForGuide = Array.from(selectedIndices).some(idx => snapshots[idx]?.aiInsight === PROCESSING);
  const [waitTimedOut, setWaitTimedOut] = useState(false);
  useEffect(() => {
    if (!waitingForGuide) { setWaitTimedOut(false); return; }
    const t = window.setTimeout(() => setWaitTimedOut(true), GUIDE_WAIT_MS);
    return () => clearTimeout(t);
  }, [waitingForGuide]);
  const blockedByGuide = waitingForGuide && !waitTimedOut;

  const anySensitive = Array.from(selectedIndices).some(i => snapshots[i]?.aiFlags?.sensitiveSpecies);
  const anyPeople = Array.from(selectedIndices).some(i => snapshots[i]?.aiFlags?.peopleVisible);
  useEffect(() => { if (anySensitive) setShowLocation(false); }, [anySensitive]);

  const handleFinalizeRef = useRef<() => void>(() => {});
  const handleFinalizeClick = async () => {
    setPublishError('');
    const activeUserId = FirebaseService.getCurrentUserId();
    const isGuest = !activeUserId || activeUserId === 'explorer_guest' || FirebaseService.isCurrentUserAnonymous();
    if (isGuest) {
        if (onRequireAccount) onRequireAccount('Create a free account to publish your sightings and keep them in your journal.', () => handleFinalizeRef.current());
        else setShowAuthModal(true);
        return;
    }
    if (snapshots.length === 0 || selectedIndices.size === 0) { setPublishError('Select at least one capture to share.'); return; }
    if (blockedByGuide) {
        setPublishError('Your guide is still analysing a capture. It will be ready in a moment.');
        return;
    }

    executeDispatch(combine && selectedIndices.size > 1 ? 'stitch' : 'separate');
  };

  handleFinalizeRef.current = handleFinalizeClick;

  const executeDispatch = async (mode: 'stitch' | 'separate', requestReview = false) => {
    setIsProcessing(true);
    const stop = new AbortController();
    stopRef.current = stop;
    /** Uploads with their progress; once they are up, the server's checks can't be cancelled */
    const publish = (snaps: Snapshot[], tagsNow: string[], extra: any) => withUploads(
        { signal: stop.signal, onProgress: (n) => setUploaded(n) },
        () => FirebaseService.publishPost(snaps, FirebaseService.getCurrentUserId()!, { feed: postToFeed, journal: true }, tagsNow,
            { ...extra, shareKey: `${reviewKeyRef.current}-${snaps.map(s => s.id).join('-')}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 200) }));
    setPublishError('');
    setCaptionError('');
    setReviewOffer(null);
    let held = '';
    let total = 0;
    try {
        // The life list as it was before this review's first share (a retry must not count those again)
        if (!speciesBeforeRef.current) {
            const set = await FirebaseService.getMySpeciesSet();
            (knownSpecies || []).forEach(n => { if (n) set.add(n.trim().toLowerCase()); });
            speciesBeforeRef.current = set;
        }
        const before = new Set(speciesBeforeRef.current);
        const selectedSnapshots = Array.from(selectedIndices).sort((a, b) => a - b).map(idx => {
            const raw = snapshots[idx];
            // A capture the guide never finished: shared with the explorer's own name, without placeholders
            const current = {
                ...raw,
                labels: (raw.labels || []).filter((l, i) => !(i === 0 && PLACEHOLDER_NAME.test((l || '').trim()))),
                aiInsight: raw.aiInsight === PROCESSING ? '' : raw.aiInsight,
            };
            const proposed = current.aiProposedLabels || [];
            return {
                ...current,
                locationArea: teen ? '' : resolvedArea,
                showLocation: showLocation && !teen,
                // Human-in-the-loop signal: did the explorer change what the AI proposed?
                humanDelta: proposed.length > 0 && JSON.stringify((current.labels || []).map(l => l.toLowerCase())) !== JSON.stringify(proposed.map(l => l.toLowerCase())),
            };
        });
        const cleanTags = tags.map(t => t.trim()).filter(Boolean);

        total = selectedSnapshots.length;
        if (mode === 'stitch') {
            const itemsForSynthesis = selectedSnapshots.map(s => ({ taxonomy: s.labels || [], ecologic: s.aiInsight || '' }));
            const synthesizedData = await GenAiService.synthesizeCollection(itemsForSynthesis).catch(() => undefined);
            const res = await publish(selectedSnapshots, cleanTags, { caption, title: synthesizedData?.title, description: synthesizedData?.description, requestReview });
            if (res?.id) lastCreatedIdRef.current = res.id;
            if (res?.held || (postToFeed && res?.isPublic === false)) held = res.message || 'It is saved in your journal, just for you.';
            selectedSnapshots.forEach(s => publishedIdsRef.current.add(s.id));
        } else {
            // Each capture is its own sighting; those already shared in this review are skipped
            for (const snap of selectedSnapshots) {
                throwIfStopped(stop.signal);
                if (publishedIdsRef.current.has(snap.id)) continue;
                const res = await publish([snap], cleanTags, { caption, requestReview });
                publishedIdsRef.current.add(snap.id);
                if (res?.id) lastCreatedIdRef.current = res.id;
                if (res?.held || (postToFeed && res?.isPublic === false)) held = res.message || 'It is saved in your journal, just for you.';
            }
        }
        const lastCreatedId = lastCreatedIdRef.current;
        if (lastCreatedId) setCreatedPostId(lastCreatedId);
        setHeldMessage(held);
        FirebaseService.logAiFeedback(selectedSnapshots, lastCreatedId).catch(() => {});
        const fresh = Array.from(new Set(selectedSnapshots.map(s => (s.labels?.[0] || '').trim()).filter(l => l && !/^(unknown|nature|unidentified)/i.test(l) && !before.has(l.toLowerCase()))));
        setNewSpecies(fresh);
        setLifeListTotal(before.size + fresh.length);
        const first = selectedSnapshots[0];
        const thumb = first ? (objectUrls[first.id]?.image || first.url || first.associatedImages?.[0]?.url || null) : null;
        setPublishedThumb(thumb);
        // The plate: the first new species if there is one, otherwise the first sighting shared
        const plateSnap = (fresh[0] && selectedSnapshots.find(s => (s.labels?.[0] || '').trim() === fresh[0])) || first;
        const plateName = (plateSnap?.labels?.[0] || '').trim();
        if (plateSnap && plateName && !/^(unknown|nature|unidentified)/i.test(plateName)) {
            const sci = [plateSnap.labels?.[1], plateSnap.aiIdentifications?.[0]?.scientificName].find(x => !!x && /^[A-Z][a-z]+ [a-z]+/.test(x));
            const now = Date.now();
            setPlate({
                name: plateName, scientific: sci || undefined,
                thumb: (objectUrls[plateSnap.id]?.image || plateSnap.url || plateSnap.associatedImages?.[0]?.url) || undefined,
                no: fresh.length ? before.size + 1 : undefined,
                firstMs: (plateSnap as any).takenAtMs || now,
                place: showLocation && !teen && !plateSnap.aiFlags?.sensitiveSpecies ? (resolvedArea || undefined) : undefined,
                season: seasonOf((plateSnap as any).takenAtMs || now, plateSnap.rawLocation?.lat),
                group: groupOf(plateSnap),
            });
        } else setPlate(null);
        setAnsweredChallenge(carriesChallengeTag(theme.id, cleanTags));
        setIsDone(true);
        onPublished?.();
        track('post_published', {
            count: selectedSnapshots.length, mode, audience: postToFeed ? 'public' : 'journal',
            corrected: selectedSnapshots.filter(s => s.humanDelta).length, caption: caption.length > 0, new_species: fresh.length,
        });

        if (geminiServiceRef.current) {
            geminiServiceRef.current.disconnect();
            geminiServiceRef.current = null;
        }
    } catch (e: any) {
        if (!(e instanceof UploadStopped && e.reason === 'cancelled')) console.error('Publish failed', e);
        // Some captures went out before this one failed: say how far it got; trying again shares the rest
        const done = Array.from(selectedIndices).filter(i => snapshots[i] && publishedIdsRef.current.has(snapshots[i].id)).length;
        const partial = done > 0 && total > 0 ? `${done} of ${total} shared. ${e instanceof PublishError && e.code === 'allowance' ? '' : 'Try again to share the rest. '}` : '';
        if (e instanceof PublishError) {
            // The server says what to fix: crop, retake, change the words, or wait for tomorrow's allowance
            track('post_held', { code: e.code });
            if (e.code === 'caption' || e.code === 'safety' || (e.details as any)?.fix === 'text') {
                // The note's words were refused: the server's own message sits by the note
                setCaptionError(e.message);
                setPublishError(`${partial}Change your note, then share again.`);
                return;
            }
            setPublishError(`${partial}${e.message}`);
            if (e.details?.canRequestReview) setReviewOffer({ mode });
            return;
        }
        if (e instanceof UploadStopped) {
            setPublishError(e.reason === 'cancelled'
                ? `${done > 0 ? `${done} of ${total} shared. ` : ''}Stopped. Your captures are still here.`
                : `${partial}The connection is too weak to send this just now. Your captures are safe here. Try again, or save a draft for later.`);
            return;
        }
        if (e?.name === 'ImageCleanError') { setPublishError(`${partial}${e.message}`); return; }
        track('post_publish_failed', { offline: navigator.onLine === false, partial: done > 0 });
        setPublishError(partial + (navigator.onLine === false
            ? "You're offline. Your captures are safe here. Reconnect and tap Share again, or save a draft."
            : "We couldn't share just now. Your captures are safe. Please try again or save a draft."));
    } finally { setIsProcessing(false); setUploaded(null); stopRef.current = null; }
  };

  if (isDone) {
      const shareLink = async () => {
          if (!createdPostId) return;
          const url = getShareUrl(createdPostId);
          try {
              if (navigator.share) await navigator.share({ title: newSpecies[0] ? `I spotted a ${newSpecies[0]} on NatureGram` : 'My NatureGram sighting', url });
              else handleCopyLink();
          } catch { /* cancelled */ }
      };
      // Share the plate itself; a bare link only when the plate can't be drawn
      const share = async () => {
          if (!createdPostId) return;
          if (!plate) return shareLink();
          setShareNote('');
          const url = getShareUrl(createdPostId);
          const res = await sharePlate({ ...plate, line: answeredChallenge ? `Answers ${theme.naturalist}'s challenge` : undefined }, { text: `${plate.name}, from my field page on NatureGram`, url });
          if (res === 'failed') return shareLink();
          // glossary-ok: the life-list plate image
          if (res === 'downloaded') setShareNote('Plate saved to your device.');
      };
      const isNew = newSpecies.length > 0;
      return (
          <div className="fixed inset-0 bg-day-bg flex flex-col items-center px-6 py-8 pt-[calc(env(safe-area-inset-top)+3rem)] text-center animate-fade-in z-[70] overflow-y-auto">
               {plate ? (
                   <motion.div
                       className="relative w-56 mb-7 shrink-0"
                       initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 16 }}
                       animate={{ opacity: 1, y: 0 }}
                       transition={{ duration: 0.9, ease: [0.2, 0.7, 0.2, 1], delay: reduceMotion ? 0 : 0.1 }}
                   >
                       {isNew && <span className="absolute -inset-16 pointer-events-none"><WonderBurst count={24} /></span>}
                       <SpecimenPlate data={plate} size="lg" stamp={isNew ? <PlateStamp>First for your list</PlateStamp> : undefined} />
                   </motion.div>
               ) : publishedThumb && (
                   <div className="relative mb-6">
                       <img src={publishedThumb} alt="" className="w-40 h-40 rounded-md object-cover" />
                   </div>
               )}
               {plate?.no && <p className="ng-kicker mb-3">No. {plate.no} in your collection</p>}
               <h2 className="ng-display mb-3">{postToFeed && !heldMessage ? 'Shared with everyone' : 'In your journal'}</h2>
               <p className="ng-body text-stone-600 mb-5 max-w-xs">{heldMessage || (postToFeed ? 'Explorers everywhere can now see what you found and learn from it.' : 'Only you can see it. You can share it with everyone any time.')}</p>
               {isNew && lifeListTotal > 0 && <p className="ng-small text-stone-700 mb-5 max-w-xs">{newSpecies.length > 1 ? `New to your list: ${newSpecies.join(', ')}. ` : ''}{lifeListMilestone(lifeListTotal, newSpecies.length)}</p>}
               {answeredChallenge && (
                   <p className="mb-5 flex items-center justify-center gap-2 text-sm text-stone-800"><Glyph name="stamp" size={20} className="text-stone-500" />You answered {theme.naturalist}'s challenge</p>
               )}
               {guideNotes && (
                   <figure className="mb-8 w-full max-w-xs text-left border-l border-theme-accent pl-5">
                       <figcaption className="ng-caption mb-1.5 flex items-center gap-1.5"><Glyph name="guide" size={14} />Your guide's notes</figcaption>
                       <p className="font-display italic text-base leading-[1.6] text-stone-700 line-clamp-5">{guideNotes}</p>
                   </figure>
               )}
               <div className="w-full max-w-xs flex flex-col items-center gap-4 pb-6">
                   {createdPostId && postToFeed && !heldMessage && (
                       <button onClick={share} className="ng-button-primary w-full">
                           <Glyph name="share" size={20} className="ng-arrow" />{/* glossary-ok: the life-list plate */}
                           {copied ? 'Link copied' : plate ? 'Share the plate' : 'Share'}
                       </button>
                   )}
                   {shareNote && <p className="ng-caption" role="status">{shareNote}</p>}
                   <button onClick={() => onViewFeed(postToFeed && !heldMessage)} className={createdPostId && postToFeed && !heldMessage ? 'ng-button-quiet w-full' : 'ng-button-primary w-full'}>{postToFeed && !heldMessage ? 'See it in the wild' : 'See it in your journal'}</button>
                   {onCaptureMore && <button onClick={onCaptureMore} className="ng-link-quiet min-h-[44px] inline-flex items-center gap-2"><Glyph name="eyeEar" size={20} className="text-stone-500" />Keep looking</button>}
               </div>
          </div>
      );
  }

  const currentSnapshot = snapshots[currentSnapIndex];
  const currentUrls = currentSnapshot ? objectUrls[currentSnapshot.id] : null;
  const currentPreviewUrl = currentSnapshot ? (currentUrls?.image || currentSnapshot.url) : null;
  const currentVideoUrl = currentSnapshot ? (currentUrls?.video || currentSnapshot.videoUrl) : null;
  const currentAudioUrl = currentSnapshot ? (currentUrls?.audio || currentSnapshot.audioUrl) : null;
  const lookingNow = isAnalyzing || (!!currentSnapshot && lookingIds.has(currentSnapshot.id));
  const stillWaiting = !!currentSnapshot && currentSnapshot.aiInsight === PROCESSING;
  // The name as the guide gave it (not changed by the explorer): its words are labelled as the AI's
  const nameFromGuide = !!currentSnapshot?.aiConfidence && !!labels[0] && (currentSnapshot.aiProposedLabels?.[0] || '').toLowerCase() === labels[0].toLowerCase();
  const insightFromGuide = !!aiInsight && !!currentSnapshot?.aiProposedBehavior && currentSnapshot.aiProposedBehavior === aiInsight;
  // Up to three other names the guide considered, each with how sure it was
  const candidates = (currentSnapshot?.aiIdentifications || [])
      .filter(c => c?.commonName && c.commonName.toLowerCase() !== (labels[0] || '').toLowerCase())
      .filter((c, i, arr) => arr.findIndex(x => x.commonName.toLowerCase() === c.commonName.toLowerCase()) === i)
      .slice(0, 3);
  const canNameAgain = !!currentSnapshot && !lookingNow && (!stillWaiting || waitTimedOut) && !!(currentSnapshot.blob || currentSnapshot.videoBlob || currentSnapshot.audioBlob || currentSnapshot.associatedImages?.length || currentSnapshot.url || currentSnapshot.videoUrl || currentSnapshot.audioUrl);
  // Named by the explorer from the start: nothing on the page is said to be the guide's
  const guideLooked = !!currentSnapshot && !!(currentSnapshot.aiResultId || currentSnapshot.aiConfidence || currentSnapshot.aiProposedLabels?.length || currentSnapshot.aiIdentifications?.length);
  const askWords = guideLooked || currentSnapshot?.aiError ? 'Name it again' : 'Ask your guide to name it';
  const photos = currentSnapshot ? extraPhotos(currentSnapshot).map(i => i.url).filter(Boolean) as string[] : [];
  const shownPhoto = photoIndex > 0 ? photos[photoIndex - 1] : null;
  const nameAgain = () => { if (currentSnapshot) { track('ai_name_again', { failed: !!currentSnapshot.aiError }); runIdentification(currentSnapshot); } };
  const openPlaceSetting = () => {
      const d = detailsRef.current;
      if (d) d.open = true;
      window.setTimeout(() => {
          const el = document.getElementById(showLocation ? 'post-location' : 'post-show-area');
          el?.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
          (el as HTMLElement | null)?.focus({ preventScroll: true });
      }, 50);
  };
  // What a public share will say about the place, in one line above the Share button
  const placeLine = teen ? 'Place hidden in teen mode'
      : anySensitive ? 'Place hidden to protect this species'
      : !showLocation ? 'Shared without a place'
      : resolvedArea ? `Shared as: near ${resolvedArea}` : 'Shared without a place';
  const remainingToShare = Array.from(selectedIndices).filter(i => snapshots[i] && !publishedIdsRef.current.has(snapshots[i].id)).length;

  return (
    <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.4, ease: [0.2, 0.7, 0.2, 1] }}
        className="fixed inset-0 bg-day-bg flex flex-col z-[70] overflow-hidden"
    >
      <header className="h-16 px-4 md:px-8 flex justify-between items-center bg-day-bg border-b border-stone-200/80 shrink-0 z-20 safe-pt box-content">
          <button onClick={() => (snapshots.length ? setConfirmLeave(true) : onClose())} aria-label="Close review" className="ng-icon-button -ml-2"><Glyph name="close" size={24} /></button>
          <div className="text-center">
              <h2 className="font-display italic text-lg text-stone-900">{selectedIndices.size > 1 && !combine ? 'Your sightings' : 'Your sighting'}</h2>
              {snapshots.length > 1 && <p className="ng-caption">{selectedIndices.size} of {snapshots.length} captures selected</p>}
          </div>
          <span className="w-11" aria-hidden="true" />
      </header>

      <main className="flex-1 flex flex-col overflow-hidden relative">
          {/* Primary Media Section - Fixed at top */}
          <div className="w-full bg-stone-950 shrink-0 flex items-center justify-center relative overflow-hidden group" style={{ height: '45vh' }}>
              {snapshots.length > 0 && currentSnapshot ? (
                  <div className="w-full h-full flex items-center justify-center">
                      {shownPhoto ? (
                          <img src={shownPhoto} className="w-full h-full object-contain" alt={`Extra photo ${photoIndex} of ${photos.length}`} />
                      ) : currentSnapshot.type === 'video' ? (
                          <div className="w-full h-full relative flex items-center justify-center">
                              <video
                                  src={currentVideoUrl!}
                                  controls
                                  className="w-full h-full object-contain z-10 transition-transform duration-300"
                                  style={{ transform: `rotate(${currentSnapshot.rotation || 0}deg)` }}
                                  playsInline
                              />
                              <div className="absolute inset-0 opacity-30 blur-3xl scale-110 pointer-events-none">
                                  <video src={currentVideoUrl!} muted className="w-full h-full object-cover transition-transform duration-300" style={{ transform: `rotate(${currentSnapshot.rotation || 0}deg)` }} />
                              </div>
                          </div>
                      ) : currentSnapshot.type === 'audio' ? (
                          <div className="w-full h-full relative flex items-center justify-center">
                              <div className="absolute inset-0 grid grid-cols-2 grid-rows-2 gap-0.5 opacity-40">
                                  {[currentSnapshot.url, ...(currentSnapshot.associatedImages?.map(i => i.url) || [])].filter(Boolean).slice(0, 4).map((url, i, arr) => (
                                      <img
                                          key={i}
                                          src={url}
                                          className={`w-full h-full object-cover ${arr.length === 1 ? 'col-span-2 row-span-2' : arr.length === 2 ? 'row-span-2' : ''}`}
                                          alt=""
                                      />
                                  ))}
                                  {[currentSnapshot.url, ...(currentSnapshot.associatedImages?.map(i => i.url) || [])].filter(Boolean).length === 0 && (
                                      <div className="col-span-2 row-span-2 bg-stone-900 flex items-center justify-center">
                                          <Glyph name="sound" size={40} strokeWidth={1.2} className="text-white/60" />
                                      </div>
                                  )}
                              </div>
                              <div className="relative z-10 flex flex-col items-center gap-5 p-8 bg-black/45 backdrop-blur-xl rounded-2xl">
                                  <Glyph name="sound" size={32} className="text-white/85" />
                                  <audio
                                      src={currentAudioUrl}
                                      controls
                                      className="w-64 h-10"
                                  />
                                  <p className="text-sm font-display italic text-white/75">Sound</p>
                              </div>
                          </div>
                      ) : (
                          <div className="w-full h-full relative flex items-center justify-center">
                              <img
                                  src={currentPreviewUrl!}
                                  className="w-full h-full object-contain z-10 transition-transform duration-300"
                                  alt="Your capture"
                              />
                              <div className="absolute inset-0 opacity-30 blur-3xl scale-110 pointer-events-none">
                                  <img src={currentPreviewUrl!} className="w-full h-full object-cover transition-transform duration-300" alt="" />
                              </div>
                              {currentAudioUrl && (
                                  <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-20 bg-black/45 backdrop-blur-xl p-2 rounded-full">
                                      <audio src={currentAudioUrl} controls className="h-10 w-64" />
                                  </div>
                              )}
                          </div>
                      )}
                      {photos.length > 0 && (
                          <div className="absolute top-4 left-[4.5rem] md:left-20 md:top-6 z-30 flex gap-2 max-w-[calc(100%-9rem)] overflow-x-auto no-scrollbar" role="group" aria-label="Pictures in this sighting">
                              {[currentSnapshot.type === 'image' ? currentPreviewUrl : null, ...photos].map((url, i) => (
                                  <button key={i} type="button" onClick={() => setPhotoIndex(i)} aria-pressed={photoIndex === i}
                                      aria-label={i === 0 ? (currentSnapshot.type === 'image' ? 'First photo' : currentSnapshot.type === 'video' ? 'The clip' : 'The sound') : `Photo ${i + (currentSnapshot.type === 'image' ? 1 : 0)}`}
                                      className={`shrink-0 w-12 h-12 rounded-md overflow-hidden border-2 flex items-center justify-center bg-stone-900 text-white ${photoIndex === i ? 'border-white' : 'border-white/30'}`}>
                                      {url ? <img src={url} alt="" className="w-full h-full object-cover" /> : <Glyph name={currentSnapshot.type === 'video' ? 'play' : 'sound'} size={20} />}
                                  </button>
                              ))}
                          </div>
                      )}
                      {snapshots.length > 1 && <button
                          onClick={() => toggleSelection(currentSnapIndex)}
                          aria-pressed={selectedIndices.has(currentSnapIndex)}
                          aria-label={selectedIndices.has(currentSnapIndex) ? 'Selected to share. Tap to leave out' : 'Not selected. Tap to include'}
                          className={`absolute top-4 right-4 md:top-6 md:right-6 z-30 w-12 h-12 rounded-full flex items-center justify-center transition-colors ${selectedIndices.has(currentSnapIndex) ? 'bg-white text-stone-900' : 'bg-black/40 backdrop-blur-md text-white'}`}
                      >
                          <Glyph name={selectedIndices.has(currentSnapIndex) ? 'checkCircle' : 'plusCircle'} size={24} />
                      </button>}
                      {!shownPhoto && (currentSnapshot.type === 'image' || currentSnapshot.type === 'video') && (
                          <button
                              onClick={async () => {
                                  if (currentSnapshot.type === 'image') {
                                      setIsProcessing(true);
                                      try {
                                          const source = currentSnapshot.blob || currentSnapshot.url;
                                          if (source) {
                                              const newBlob = await rotateImageBlob(source, 90);
                                              updateSnapshot(currentSnapshot.id, { blob: newBlob, url: undefined });
                                              setSnapshots(prev => prev.map((s, i) => i === currentSnapIndex ? { ...s, blob: newBlob, url: undefined } : s));

                                              // Update object URLs
                                              setObjectUrls(prev => ({
                                                  ...prev,
                                                  [currentSnapshot.id]: {
                                                      ...prev[currentSnapshot.id],
                                                      image: URL.createObjectURL(newBlob)
                                                  }
                                              }));
                                          }
                                      } catch (e) {
                                          console.error("Failed to rotate image", e);
                                          setPublishError("Couldn't rotate that image.");
                                      } finally {
                                          setIsProcessing(false);
                                      }
                                  } else {
                                      const newRotation = ((currentSnapshot.rotation || 0) + 90) % 360;
                                      updateSnapshot(currentSnapshot.id, { rotation: newRotation });
                                      setSnapshots(prev => prev.map((s, i) => i === currentSnapIndex ? { ...s, rotation: newRotation } : s));
                                  }
                              }}
                              disabled={isProcessing}
                              aria-label="Rotate 90 degrees"
                              className="absolute top-4 left-4 md:top-6 md:left-6 z-30 w-12 h-12 rounded-full flex items-center justify-center transition-colors bg-black/40 backdrop-blur-md text-white disabled:opacity-50"
                          >
                              <Glyph name="rotate" size={24} />
                          </button>
                      )}
                  </div>
              ) : (
                  <div className="text-center text-white/50">
                      <Glyph name="landscape" size={40} strokeWidth={1.2} className="mb-4" />
                      <h3 className="font-display italic text-xl">No captures in this session</h3>
                  </div>
              )}
          </div>

          {/* Scrollable Content Section */}
          <div className="flex-1 overflow-y-auto overscroll-contain no-scrollbar bg-day-bg">
              <div className="px-6 py-8 md:p-12 max-w-2xl mx-auto pb-12">
                  {guideNotes && (
                      <section className="mb-10 border-l border-theme-accent pl-5" aria-labelledby="guide-notes-title">
                          <h3 id="guide-notes-title" className="ng-caption mb-2 flex items-center gap-1.5"><Glyph name="guide" size={14} />Your guide's notes from this outing</h3>
                          <p className="font-display italic text-base leading-[1.6] text-stone-700">{guideNotes}</p>
                      </section>
                  )}
                  {snapshots.length > 1 && (
                      <div className="mb-10">
                          <div className="flex items-center justify-between mb-4">
                              <span className="ng-label">Your captures</span>
                              <button
                                  onClick={() => setSelectedIndices(selectedIndices.size === snapshots.length ? new Set() : new Set(snapshots.map((_, i) => i)))}
                                  className="ng-link-quiet min-h-[44px]"
                              >
                                  {selectedIndices.size === snapshots.length ? 'Deselect all' : 'Select all'}
                              </button>
                          </div>
                          <div className="flex gap-3 overflow-x-auto no-scrollbar pb-2">
                              {snapshots.map((snap, i) => (
                                  <button
                                      key={snap.id}
                                      onClick={() => setCurrentSnapIndex(i)}
                                      className={`relative shrink-0 w-20 aspect-square rounded-md overflow-hidden transition-opacity ring-offset-2 ring-offset-day-bg ${currentSnapIndex === i ? 'ring-2 ring-stone-900' : 'opacity-60 hover:opacity-100'}`}
                                  >
                                      {snap.type === 'audio' ? (
                                          snap.associatedImages && snap.associatedImages.length > 0 ? (
                                              <img src={snap.associatedImages[0].url} className="w-full h-full object-cover" alt="" />
                                          ) : (
                                              <div className="w-full h-full bg-stone-900 flex items-center justify-center">
                                                  <Glyph name="sound" size={24} className="text-white/80" />
                                              </div>
                                          )
                                      ) : snap.type === 'video' && !(objectUrls[snap.id]?.image || snap.url) ? (
                                          <video src={`${objectUrls[snap.id]?.video || snap.videoUrl}#t=0.1`} muted playsInline preload="metadata" className="w-full h-full object-cover bg-stone-900" style={{ transform: `rotate(${snap.rotation || 0}deg)` }} />
                                      ) : (
                                          <img
                                            src={objectUrls[snap.id]?.image || snap.url}
                                            className="w-full h-full object-cover"
                                            style={snap.type === 'video' ? { transform: `rotate(${snap.rotation || 0}deg)` } : undefined}
                                            alt=""
                                          />
                                      )}
                                      {!selectedIndices.has(i) && (
                                          <div className="absolute inset-0 bg-stone-900/60 flex items-center justify-center">
                                              <Glyph name="close" size={14} className="text-white" />
                                          </div>
                                      )}
                                  </button>
                              ))}
                          </div>
                      </div>
                  )}

                  {snapshots.length > 0 && (
                      <div className="space-y-7">
                          {/* 1. The name, pre-filled by the guide, with its confidence in words */}
                          <section>
                              <label htmlFor="post-labels" className="block ng-label mb-2">What did you see?</label>
                              <input
                                  id="post-labels"
                                  type="text"
                                  placeholder="e.g. Indian peafowl"
                                  value={labels[0] || ''}
                                  onChange={(e) => editLabels([e.target.value, ...labels.slice(1)])}
                                  onBlur={() => editLabels(labels.map(l => (l || '').trim()).filter(Boolean))}
                                  aria-describedby="post-labels-hint"
                                  className="ng-field-line text-[28px] leading-[1.2] font-display italic"
                              />
                              <p id="post-labels-hint" className="ng-caption mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1" aria-live="polite">
                                  {stillWaiting && waitTimedOut
                                      ? <><Glyph name="guide" size={14} className="text-stone-500" /><span className="text-stone-700">Your guide is taking too long. You can name it yourself.</span></>
                                      : lookingNow
                                      ? <><span className="inline-flex" aria-hidden="true"><Glyph name="guide" size={14} /></span>Identifying…</>
                                      : <>{nameFromGuide && confidenceWords(currentSnapshot?.aiConfidence) && <><Glyph name="guide" size={14} className="text-stone-500" /><span className="text-stone-700">From your guide (AI): {confidenceWords(currentSnapshot?.aiConfidence)}.</span></>}<span>{guideLooked && labels[0] ? "Change it if it's wrong." : labels[0] ? 'Named by you.' : "Type a name if you know it, or leave it blank for others to help."}</span></>}
                              </p>
                              {!lookingNow && candidates.length > 0 && (
                                  <div className="mt-3">
                                      <p className="ng-caption mb-1.5">Could also be:</p>
                                      <div className="flex flex-wrap gap-2">
                                          {candidates.map(c => (
                                              <button
                                                  key={c.commonName}
                                                  type="button"
                                                  onClick={() => editLabels([c.commonName, ...(c.scientificName && c.scientificName.toLowerCase() !== c.commonName.toLowerCase() ? [c.scientificName] : [])])}
                                                  aria-label={`Use ${c.commonName} as the name (your guide: ${candidateWords(c.confidence)})`}
                                                  className="min-h-[44px] px-4 rounded-full border border-stone-300 text-sm text-stone-900 hover:border-stone-900 transition-colors"
                                              >
                                                  <span className="font-display italic">{c.commonName}</span>
                                                  <span className="text-stone-500"> · {candidateWords(c.confidence)}</span>
                                              </button>
                                          ))}
                                      </div>
                                  </div>
                              )}
                              {canNameAgain && (
                                  <button type="button" onClick={nameAgain} className="mt-2 ng-link-quiet min-h-[44px] inline-flex items-center gap-2">
                                      <Glyph name="guide" size={16} className="text-stone-500" />{askWords}
                                  </button>
                              )}
                          </section>

                          {/* Notes about this capture: the fungi warning always, then only the most important other one */}
                          {(() => {
                              const fungi = isFungiPost({ labels }) || !!currentSnapshot?.aiFlags?.fungi;
                              const warn = 'text-sm text-amber-950 border-l-2 border-amber-600 pl-3.5 py-1 leading-[1.6]';
                              const quiet = 'text-sm text-stone-700 border-l border-stone-300 pl-3.5 py-1 leading-[1.6] flex gap-2';
                              const note: React.ReactNode =
                                  currentSnapshot?.aiSafetyNote && !fungi ? <p className="text-sm text-red-900 border-l-2 border-red-700 pl-3.5 py-1 leading-[1.6]">{currentSnapshot.aiSafetyNote}</p>
                                  : currentSnapshot?.aiError ? <p className={warn}>{currentSnapshot.aiError.replace(/[.\s]+$/, '')}. Name it yourself, or ask your guide again.</p>
                                  : currentSnapshot?.aiFlags?.isNatureSubject === false ? <p className={warn}>This doesn't look like wild nature.</p>
                                  : anyPeople ? <p className={quiet}><Glyph name="person" size={20} className="text-stone-500 shrink-0" /><span>People may be visible. Share only if they're happy to appear.</span></p>
                                  : anySensitive ? <p className={quiet}><Glyph name="shield" size={20} className="text-stone-500 shrink-0" /><span>Location hidden to protect this species.</span></p>
                                  : currentSnapshot?.needsExpertReview ? <p className={quiet}><span>Not sure of this name. Check it before sharing.</span></p>
                                  : null;
                              if (!fungi && !note) return null;
                              return <div className="space-y-3 -mt-3">{fungi && <FungiWarning />}{note}</div>;
                          })()}

                          {/* 2. One thing about it */}
                          <section>
                              <label htmlFor="post-caption" className="block ng-label mb-2">Your note</label>
                              <textarea
                                  id="post-caption"
                                  value={caption}
                                  onChange={(e) => { setCaption(e.target.value.slice(0, 2200)); if (captionError) setCaptionError(''); }}
                                  placeholder="What did you notice? What was it doing?"
                                  rows={3}
                                  aria-invalid={!!captionError}
                                  aria-describedby={captionError ? 'post-caption-error' : undefined}
                                  className="ng-field w-full p-4 leading-[1.65] resize-none"
                              />
                              {captionError && <p id="post-caption-error" role="alert" className="mt-2 text-sm text-red-900 border-l-2 border-red-700 pl-3.5 py-1 leading-[1.6]">{captionError}</p>}
                              {caption.length > 1800 && <p className="ng-caption text-right mt-1 tabular">{caption.length}/2200</p>}
                          </section>

                          {/* 3. Who can see it */}
                          <fieldset>
                              <legend className="block ng-label mb-2">Who can see it?</legend>
                              {waiting && <p className="mb-3 text-sm text-stone-600 leading-[1.6]">Sharing opens once a grown-up says yes. Until then your sightings are saved for you.</p>}
                              <div className={`grid gap-3 ${waiting ? '' : 'grid-cols-2'}`}>
                                  {([
                                      { v: true, icon: 'public', title: 'Share with everyone', desc: 'Everyone on NatureGram, and your journal' },
                                      { v: false, icon: 'fingerprint', title: 'Only me', desc: 'Just in your journal' },
                                  ]).filter(opt => !waiting || !opt.v).map(opt => (
                                      <label key={String(opt.v)} className={`cursor-pointer p-4 rounded-xl border transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-theme-accent/40 ${postToFeed === opt.v ? 'border-stone-900' : 'border-stone-200 hover:border-stone-300'}`}>
                                          <input type="radio" name="audience" className="sr-only" checked={postToFeed === opt.v} onChange={() => setPostToFeed(opt.v)} />
                                          <span className="flex items-center gap-2 font-medium text-stone-900">{opt.icon === 'fingerprint' ? <Glyph name="rings" size={20} /> : <Glyph name="globe" size={20} />}{opt.title}</span>
                                          <span className="block ng-caption mt-1">{opt.desc}</span>
                                      </label>
                                  ))}
                              </div>
                          </fieldset>

                          {selectedIndices.size > 1 && (
                              <label className="flex items-center justify-between gap-4 cursor-pointer border-y border-stone-200/80 py-4">
                                  <span className="min-w-0">
                                      <span className="block font-medium text-stone-900 text-sm">Combine into one sighting</span>
                                      <span className="block ng-caption mt-0.5">{combine ? `All ${selectedIndices.size} captures together, with a few lines on the outing` : `${selectedIndices.size} separate sightings, each with its own name`}</span>
                                  </span>
                                  <input type="checkbox" role="switch" checked={combine} onChange={e => setCombine(e.target.checked)} className="sr-only peer" />
                                  <span aria-hidden="true" className={`relative shrink-0 w-11 h-6 rounded-full transition-colors peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-[rgb(var(--theme-accent-rgb))] ${combine ? 'bg-stone-900' : 'bg-stone-300'}`}>
                                      <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${combine ? 'left-[22px]' : 'left-0.5'}`} />
                                  </span>
                              </label>
                          )}

                          {/* Everything else, already filled in by the guide */}
                          <details ref={detailsRef} className="group border-y border-stone-200/80">
                              <summary className="cursor-pointer list-none flex items-center justify-between gap-3 min-h-[56px] font-medium text-stone-800 text-sm">
                                  <span>More details{guideLooked && <span className="font-normal text-stone-500"> · from your guide (AI)</span>}</span>
                                  <Glyph name="chevronDown" size={20} className="text-stone-500 transition-transform group-open:rotate-180" />
                              </summary>
                              <div className="pb-6 pt-2 space-y-7">
                                  <section>
                                      <label htmlFor="post-scientific" className="block ng-label mb-2">Scientific name</label>
                                      <input
                                          id="post-scientific"
                                          type="text"
                                          placeholder="If you know it"
                                          value={labels[1] || ''}
                                          onChange={(e) => editLabels([labels[0] || '', e.target.value, ...labels.slice(2)])}
                                          onBlur={() => editLabels(labels.map(l => (l || '').trim()).filter(Boolean))}
                                          className="ng-field w-full px-4 py-3 font-display italic placeholder:not-italic"
                                      />
                                  </section>

                                  {!!currentSnapshot?.aiIdentifications?.length && (
                                      <section className="border-l border-stone-300 pl-4 text-sm text-stone-700 leading-[1.6]">
                                          <h4 className="ng-label">Why your guide thinks so <span className="font-normal text-stone-500">(AI)</span></h4>
                                          <ul className="mt-2 space-y-2">
                                              {currentSnapshot.aiIdentifications.map((id, i) => (
                                                  <li key={i}><strong>{id.commonName}</strong>{id.scientificName && <em className="text-stone-500"> · {id.scientificName}</em>} <span className="text-xs text-stone-500">({id.rank}, {id.confidence} confidence)</span><br />{id.evidence}</li>
                                              ))}
                                          </ul>
                                      </section>
                                  )}

                                  <section>
                                      <label htmlFor="post-insight" className="block ng-label mb-2">Why it does this <span className="font-normal text-stone-500">{insightFromGuide ? '· From your guide (AI), a draft to edit freely' : '(edit freely)'}</span></label>
                                      <div className="relative">
                                          <textarea
                                              id="post-insight"
                                              value={aiInsight}
                                              onChange={(e) => editInsight(e.target.value)}
                                              placeholder="What it was doing, and why"
                                              className={`ng-field ng-justify w-full p-4 font-display leading-[1.6] resize-none h-36 ${lookingNow && aiInsight === PROCESSING ? 'opacity-60' : ''}`}
                                          />
                                          {lookingNow && aiInsight === PROCESSING && (
                                              <div className="absolute inset-0 flex items-center justify-center rounded-lg pointer-events-none" role="status">
                                                  <div className="flex flex-col items-center gap-3">
                                                      <PressingLoader size={28} />
                                                      <span className="text-sm font-display italic text-stone-700">Your guide is analysing…</span>
                                                  </div>
                                              </div>
                                          )}
                                      </div>
                                  </section>

                                  <section>
                                      <div className="flex items-center justify-between mb-2">
                                          <label htmlFor="post-location" className="ng-label">Location</label>
                                          {!teen && <label className="flex items-center gap-2 text-sm text-stone-700 cursor-pointer min-h-[44px]">
                                              <input
                                                  id="post-show-area"
                                                  type="checkbox"
                                                  checked={showLocation}
                                                  onChange={(e) => setShowLocation(e.target.checked)}
                                                  className="w-4 h-4 accent-stone-900"
                                              />
                                              Show area
                                          </label>}
                                      </div>
                                      <div className={`relative transition-opacity ${showLocation && !teen ? '' : 'opacity-40'}`}>
                                          <Glyph name="pin" size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-stone-500" />
                                          <input
                                              id="post-location"
                                              type="text"
                                              value={resolvedArea}
                                              placeholder="Add a place"
                                              disabled={!showLocation || teen}
                                              onChange={(e) => setResolvedArea(e.target.value)}
                                              className="ng-field w-full pl-11 pr-4 py-3"
                                          />
                                      </div>
                                      <p className="ng-caption mt-2">{teen ? 'Place hidden in teen mode. ' : ''}Only the approximate area is shown. Exact GPS is never public. It stays in your journal, just for you.</p>
                                      {(currentSnapshot as any)?.takenAtMs && <p className="ng-caption mt-2 flex items-center gap-1.5"><Glyph name="sun" size={14} className="text-stone-400" />Taken {shortDate((currentSnapshot as any).takenAtMs)}</p>}
                                  </section>

                                  <section>
                                      <label htmlFor="post-tags" className="block ng-label mb-2">Hashtags</label>
                                      <div className="relative">
                                          <Glyph name="tag" size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-stone-500" />
                                          <input
                                              id="post-tags"
                                              type="text"
                                              value={tags.join(' ')}
                                              onChange={(e) => { tagsTouchedRef.current = true; setTags(e.target.value.split(/\s+/).map(t => t && !t.startsWith('#') ? `#${t}` : t)); }}
                                              placeholder="#birding #monsoon"
                                              className="ng-field w-full pl-11 pr-4 py-3"
                                          />
                                      </div>
                                  </section>
                              </div>
                          </details>
                      </div>
                  )}
              </div>
          </div>

          {/* Static Finalize Button at Bottom */}
          <div className="shrink-0 px-6 pt-4 bg-day-bg border-t border-stone-200/80 z-20 pb-[calc(1rem+env(safe-area-inset-bottom))]">
              {postToFeed && selectedIndices.size > 0 && !publishError && (
                  <p className="mb-2 ng-caption text-center flex items-center justify-center gap-1.5 flex-wrap">
                      <Glyph name="pin" size={14} className="text-stone-500" />
                      <span>{placeLine}</span>
                      {!teen && !anySensitive && (
                          <>
                              <span aria-hidden="true">·</span>
                              <button type="button" onClick={openPlaceSetting} className="ng-link-quiet min-h-[44px] -my-3" aria-label="Change the place shown with this sighting">
                                  {showLocation && !resolvedArea ? 'Add a place' : 'Change'}
                              </button>
                          </>
                      )}
                  </p>
              )}
              {/* "Only me" saves don't use the sharing allowance, so it's only mentioned for public shares */}
              {postToFeed && sharesLeft !== null && sharesLeft <= 3 && !publishError && (
                  <p className="mb-3 ng-caption text-center">
                      {sharesLeft === 0 ? `You've shared ${month!.shares.limit} sightings this month. Save this one with "Only me" and share it from ${month!.resetsOn}.` : `You can share ${sharesLeft} more this month.${!combine && remainingToShare > sharesLeft ? ` Choose ${sharesLeft}, or combine them into one sighting.` : ''}`}
                  </p>
              )}
              {waitingForGuide && waitTimedOut && !publishError && (
                  <p className="mb-3 ng-caption text-center" role="status">Your guide is taking too long. You can name it yourself.</p>
              )}
              {publishError && (
                  <div role="alert" className="mb-3 text-sm text-stone-800 border-l-2 border-amber-600 pl-3.5 py-1 leading-[1.6]">
                      <p>{publishError}</p>
                      {reviewOffer && (
                          <button onClick={() => executeDispatch(reviewOffer.mode, true)} disabled={isProcessing} className="mt-1 ng-link-quiet min-h-[44px]">
                              I think this is fine. Ask for a review
                          </button>
                      )}
                  </div>
              )}
              <button
                  onClick={handleFinalizeClick}
                  disabled={isProcessing || selectedIndices.size === 0 || blockedByGuide}
                  aria-busy={isProcessing}
                  className="ng-button-primary w-full max-w-2xl mx-auto flex min-h-[52px] text-base"
              >
                  {isProcessing ? (
                      <>
                          <span className="w-4 h-4 border-[1.5px] border-white/80 border-t-transparent animate-spin rounded-full" aria-hidden="true" />
                          <span>{uploaded !== null && uploaded < 1 ? `Uploading ${Math.round(uploaded * 100)}%` : postToFeed ? 'Sharing…' : 'Saving…'}</span>
                      </>
                  ) : (blockedByGuide ? (
                      <>
                          <span className="inline-flex" aria-hidden="true"><Glyph name="guide" size={20} /></span>
                          <span>Waiting for your guide…</span>
                      </>
                  ) : (
                      <>
                          {postToFeed ? <Glyph name="globe" size={20} className="ng-arrow" /> : <Glyph name="rings" size={20} className="ng-arrow" />}
                          <span>{selectedIndices.size === 0 ? 'Select a capture'
                              : remainingToShare < selectedIndices.size && remainingToShare > 0 && !combine ? (postToFeed ? `Share the other ${remainingToShare}` : `Save the other ${remainingToShare}`)
                              : postToFeed ? (selectedIndices.size > 1 && !combine ? `Share ${selectedIndices.size} sightings` : 'Share') : 'Save for only me'}</span>
                      </>
                  ))}
              </button>
              {isProcessing && uploaded !== null && uploaded < 1 && (
                  <div className="max-w-2xl mx-auto mt-2 flex items-center gap-4">
                      <div className="flex-1 h-1 rounded-full bg-stone-200 overflow-hidden" role="progressbar" aria-label="Uploading" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(uploaded * 100)}>
                          <div className="h-full bg-stone-900 transition-[width] duration-300" style={{ width: `${Math.round(uploaded * 100)}%` }} />
                      </div>
                      <button type="button" onClick={() => stopRef.current?.abort()} className="ng-link-quiet min-h-[44px]">Stop</button>
                  </div>
              )}
          </div>
      </main>

      {confirmLeave && (
          <div className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center ng-scrim animate-fade-in" role="dialog" aria-modal="true" aria-labelledby="leave-title" onClick={(e) => { if (e.target === e.currentTarget) closeLeave(); }}>
              <div className="w-full sm:max-w-sm ng-sheet p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] animate-slide-up">
                  <h3 id="leave-title" className="ng-subtitle">Save your {snapshots.length} capture{snapshots.length === 1 ? '' : 's'}?</h3>
                  {/* Drafts live with an account: a guest is told so before tapping, never after */}
                  <p className="ng-small mt-1 mb-6">{userMode?.isAnonymous
                    ? 'Drafts are kept with a free account. Create one and this draft is saved straight away, or discard the captures.'
                    : 'Save a draft to finish later, or discard them for good.'}</p>
                  <div className="flex flex-col items-center gap-3">
                      <button autoFocus onClick={() => { closeLeave(); onSaveDraft(); }} className="ng-button-primary w-full">{userMode?.isAnonymous ? 'Create an account and save' : 'Save draft'}</button>
                      <button onClick={closeLeave} className="ng-button-quiet w-full">Keep editing</button>
                      <button onClick={() => { closeLeave(); onClose(); }} className="min-h-[44px] px-4 text-sm font-medium text-red-800 underline decoration-red-200 underline-offset-[6px] hover:decoration-red-800">Discard</button>
                  </div>
              </div>
          </div>
      )}

      {showAuthModal && <AuthModal onClose={() => setShowAuthModal(false)} onSuccess={() => { setShowAuthModal(false); setTimeout(() => handleFinalizeRef.current(), 300); }} />}
    </motion.div>
  );
};

export default PostSessionView;
