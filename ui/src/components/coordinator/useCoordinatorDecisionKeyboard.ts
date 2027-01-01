import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AttentionItem } from "@paperclipai/shared";
import { attentionCloseModes } from "@/lib/attention-close";
import {
  findDecisionCardPrimaryAction,
  hasBlockingShortcutDialog,
  hasOpenShortcutPopoverOrMenu,
  isKeyboardShortcutTextInputTarget,
  isMacPlatform,
  resolveCoordinatorDecisionKeyAction,
} from "@/lib/keyboardShortcuts";
import { useCommandKeyHeld } from "@/hooks/useKeyboardShortcuts";
import { needsYouArtifact } from "./CoordinatorReviewPanel";
import { needsYouTaskRef } from "./NeedsYouCardParts";
import { needsYouReviewTabId } from "./CoordinatorNeedsYouSidePanel";

interface UseCoordinatorDecisionKeyboardOptions {
  sectionRef: RefObject<HTMLElement | null>;
  keyboardItems: readonly AttentionItem[];
  historyOpen: boolean;
  archivedView: boolean;
  closingItemId: string | null;
  reviewPanelOpen: boolean;
  panelVisible: boolean;
  isMobile: boolean;
  activeReviewTabId: string | null;
  reducedMotion: boolean;
  resetKey: string;
  archiveCard: (item: AttentionItem) => void;
  restoreCard: (item: AttentionItem) => Promise<boolean>;
  showReview: (item: AttentionItem) => void;
  closeReviewTab: (tabId: string) => void;
  navigate: (href: string) => void;
}

function findCardElement(section: HTMLElement | null, cardId: string): HTMLElement | null {
  const cards = section?.querySelectorAll<HTMLElement>("[data-attention-card]");
  return cards ? Array.from(cards).find((node) => node.dataset.attentionCard === cardId) ?? null : null;
}

function isCardVisible(cardEl: HTMLElement | null): cardEl is HTMLElement {
  if (!cardEl) return false;
  return cardEl.closest("details:not([open])") === null;
}

function hasUnconfirmedForOtherGate(cardEl: HTMLElement): boolean {
  const gate = cardEl.querySelector<HTMLElement>("[data-attention-for-other-gate]");
  return gate !== null && gate.dataset.attentionForOtherGate !== "confirmed";
}

export function useCoordinatorDecisionKeyboard({
  sectionRef,
  keyboardItems,
  historyOpen,
  archivedView,
  closingItemId,
  reviewPanelOpen,
  panelVisible,
  isMobile,
  activeReviewTabId,
  reducedMotion,
  resetKey,
  archiveCard,
  restoreCard,
  showReview,
  closeReviewTab,
  navigate,
}: UseCoordinatorDecisionKeyboardOptions) {
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const archivedUndoStackRef = useRef<AttentionItem[]>([]);
  const selectedIndexRef = useRef(-1);
  const scrollSelectionRef = useRef(false);
  const focusSelectionRef = useRef(false);
  const resetGenerationRef = useRef(0);
  const lastResetKeyRef = useRef(resetKey);
  if (lastResetKeyRef.current !== resetKey) {
    lastResetKeyRef.current = resetKey;
    resetGenerationRef.current += 1;
    archivedUndoStackRef.current = [];
  }

  const isMac = useMemo(() => isMacPlatform(), []);
  const cmdHeld = useCommandKeyHeld(!historyOpen && selectedCardId !== null);

  useEffect(() => {
    setSelectedCardId(null);
    selectedIndexRef.current = -1;
  }, [resetKey]);

  const markCardArchived = useCallback((item: AttentionItem) => {
    if (!archivedView) {
      archivedUndoStackRef.current = [
        ...archivedUndoStackRef.current.filter((entry) => entry.id !== item.id),
        item,
      ];
    }
  }, [archivedView]);

  const markCardRestored = useCallback((item: AttentionItem): boolean => {
    const current = archivedUndoStackRef.current;
    if (!current.some((entry) => entry.id === item.id)) return false;
    archivedUndoStackRef.current = current.filter((entry) => entry.id !== item.id);
    return true;
  }, []);

  const selectRestoredCard = useCallback((cardId: string) => {
    scrollSelectionRef.current = true;
    focusSelectionRef.current = true;
    setSelectedCardId(cardId);
  }, []);

  useEffect(() => {
    if (!selectedCardId) {
      selectedIndexRef.current = -1;
      return;
    }
    const idx = keyboardItems.findIndex((item) => item.id === selectedCardId);
    if (idx >= 0) {
      selectedIndexRef.current = idx;
      return;
    }
    if (keyboardItems.length === 0) {
      selectedIndexRef.current = -1;
      setSelectedCardId(null);
      return;
    }
    const nextIndex = selectedIndexRef.current >= 0
      ? Math.min(selectedIndexRef.current, keyboardItems.length - 1)
      : 0;
    const nextId = keyboardItems[nextIndex]?.id ?? null;
    if (nextId) {
      focusSelectionRef.current = true;
    }
    setSelectedCardId(nextId);
  }, [keyboardItems, selectedCardId]);

  useEffect(() => {
    if (!selectedCardId) return;
    const shouldScroll = scrollSelectionRef.current;
    const shouldFocus = focusSelectionRef.current;
    if (!shouldScroll && !shouldFocus) return;
    scrollSelectionRef.current = false;
    focusSelectionRef.current = false;
    const el = findCardElement(sectionRef.current, selectedCardId);
    if (!isCardVisible(el)) return;
    if (shouldFocus) {
      el.focus({ preventScroll: true });
    }
    if (shouldScroll) {
      el.scrollIntoView?.({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
    }
  }, [selectedCardId, reducedMotion, sectionRef]);

  const stateRef = useRef({
    keyboardItems,
    selectedCardId,
    archivedView,
    closingItemId,
    reviewPanelOpen,
    panelVisible,
    isMobile,
    activeReviewTabId,
    archiveCard,
    restoreCard,
    showReview,
    closeReviewTab,
    navigate,
    markCardArchived,
    markCardRestored,
  });
  stateRef.current.keyboardItems = keyboardItems;
  stateRef.current.selectedCardId = selectedCardId;
  stateRef.current.archivedView = archivedView;
  stateRef.current.closingItemId = closingItemId;
  stateRef.current.reviewPanelOpen = reviewPanelOpen;
  stateRef.current.panelVisible = panelVisible;
  stateRef.current.isMobile = isMobile;
  stateRef.current.activeReviewTabId = activeReviewTabId;
  stateRef.current.archiveCard = archiveCard;
  stateRef.current.restoreCard = restoreCard;
  stateRef.current.showReview = showReview;
  stateRef.current.closeReviewTab = closeReviewTab;
  stateRef.current.navigate = navigate;
  stateRef.current.markCardArchived = markCardArchived;
  stateRef.current.markCardRestored = markCardRestored;

  useEffect(() => {
    if (historyOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const st = stateRef.current;
      const action = resolveCoordinatorDecisionKeyAction({
        defaultPrevented: event.defaultPrevented,
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        target: event.target,
        hasOpenDialog: hasBlockingShortcutDialog(document),
        hasOpenPopoverOrMenu: hasOpenShortcutPopoverOrMenu(document),
        hasSelection: st.selectedCardId !== null,
        hasUndoableArchive: archivedUndoStackRef.current.length > 0,
      });
      if (action === "ignore") return;

      if (action === "undo_archive") {
        const stack = archivedUndoStackRef.current;
        const itemToRestore = stack[stack.length - 1];
        if (!itemToRestore) return;
        event.preventDefault();
        const generation = resetGenerationRef.current;
        const restorePromise = st.restoreCard(itemToRestore);
        st.markCardRestored(itemToRestore);
        void restorePromise.then((restored) => {
          if (!restored && resetGenerationRef.current === generation) {
            st.markCardArchived(itemToRestore);
          }
        });
        return;
      }

      if (action === "clear_selection") {
        event.preventDefault();
        if (st.selectedCardId) {
          const currentEl = findCardElement(sectionRef.current, st.selectedCardId);
          if (currentEl && document.activeElement === currentEl) {
            currentEl.blur();
          }
        }
        setSelectedCardId(null);
        return;
      }

      const rows = new Set(Array.from(
        sectionRef.current?.querySelectorAll<HTMLElement>("[data-decision-row]") ?? [],
        row => row.dataset.decisionRow,
      ));
      const visibleItems = st.keyboardItems.filter((item) =>
        rows.has(item.id) || isCardVisible(findCardElement(sectionRef.current, item.id)),
      );
      if (visibleItems.length === 0) return;

      if (action === "next" || action === "previous") {
        event.preventDefault();
        const currentId = st.selectedCardId ?? sectionRef.current
          ?.querySelector<HTMLElement>('[data-decision-row][aria-current="true"]')?.dataset.decisionRow;
        const currentIndex = visibleItems.findIndex((item) => item.id === currentId);
        const offset = action === "next" ? 1 : -1;
        const nextIndex = currentIndex < 0
          ? action === "next"
            ? 0
            : visibleItems.length - 1
          : (currentIndex + offset + visibleItems.length) % visibleItems.length;
        const nextId = visibleItems[nextIndex]?.id ?? null;
        scrollSelectionRef.current = true;
        focusSelectionRef.current = true;
        if (nextId && nextId === st.selectedCardId) {
          // Single-card or same-card selection: still move focus to the neutral card element.
          const el = findCardElement(sectionRef.current, nextId);
          if (isCardVisible(el)) {
            el.focus({ preventScroll: true });
            el.scrollIntoView?.({ block: "nearest", behavior: reducedMotion ? "auto" : "smooth" });
          }
          scrollSelectionRef.current = false;
          focusSelectionRef.current = false;
        }
        setSelectedCardId(nextId);
        return;
      }

      const selectedItem = st.selectedCardId
        ? visibleItems.find((item) => item.id === st.selectedCardId) ?? null
        : null;
      if (!selectedItem) return;
      const cardEl = findCardElement(sectionRef.current, selectedItem.id);
      if (!isCardVisible(cardEl)) return;

      if (action === "archive") {
        if (st.archivedView || st.closingItemId === selectedItem.id) return;
        if (!attentionCloseModes(selectedItem).includes("archive")) return;
        event.preventDefault();
        st.archiveCard(selectedItem);
        return;
      }

      if (action === "primary_action") {
        if (isKeyboardShortcutTextInputTarget(event.target) && !cardEl.contains(event.target as Node)) {
          return;
        }
        const primaryEl = findDecisionCardPrimaryAction(cardEl);
        if (!primaryEl) return;
        event.preventDefault();
        primaryEl.click();
        return;
      }

      if (action === "open_or_review") {
        const artifactRowEl = cardEl.querySelector<HTMLElement>("[data-attention-artifact-row]");
        if (artifactRowEl) {
          event.preventDefault();
          artifactRowEl.click();
          return;
        }
        const artifact = needsYouArtifact(selectedItem);
        if (artifact) {
          if (hasUnconfirmedForOtherGate(cardEl)) return;
          event.preventDefault();
          const tabId = needsYouReviewTabId(selectedItem);
          const panelOpen = st.reviewPanelOpen && (st.isMobile || st.panelVisible);
          if (panelOpen && st.activeReviewTabId === tabId) {
            st.closeReviewTab(tabId);
          } else {
            st.showReview(selectedItem);
          }
          return;
        }
        const taskLinkEl = cardEl.querySelector<HTMLElement>("[data-attention-task-link]");
        if (taskLinkEl) {
          event.preventDefault();
          taskLinkEl.click();
          return;
        }
        const href = needsYouTaskRef(selectedItem)?.href ?? selectedItem.subject.href;
        if (href && !hasUnconfirmedForOtherGate(cardEl)) {
          event.preventDefault();
          st.navigate(href);
        }
        return;
      }

      if (action === "open_task") {
        const taskLinkEl = cardEl.querySelector<HTMLElement>("[data-attention-task-link]");
        if (taskLinkEl) {
          event.preventDefault();
          taskLinkEl.click();
          return;
        }
        const href = needsYouTaskRef(selectedItem)?.href ?? selectedItem.subject.href;
        if (!href || hasUnconfirmedForOtherGate(cardEl)) return;
        event.preventDefault();
        st.navigate(href);
        return;
      }

      if (action === "open_menu") {
        const trigger = cardEl.querySelector<HTMLButtonElement>("[data-attention-close-trigger]");
        if (!trigger || trigger.disabled) return;
        event.preventDefault();
        trigger.focus();
        trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [historyOpen, reducedMotion, sectionRef]);

  return {
    selectedCardId,
    setSelectedCardId,
    isMac,
    cmdHeld,
    markCardArchived,
    markCardRestored,
    selectRestoredCard,
  };
}
