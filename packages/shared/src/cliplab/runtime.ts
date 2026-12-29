// ClipLab runtime adapted for Paperclip; geometry/animation model remain upstream.
// See PROVENANCE.md and LICENSE.
import { CharacterRenderer } from './renderer.js'
import { sampleDefinition, animationDuration, faceLayers, mixFaceLayers, mixPose, type Sample, type Definition } from './model.js'
import { centeredGaze, easeGaze, pointerGaze } from './gaze.js'
export interface CharacterOptions {
  animation?: string; initialTime?: number; followCursor?: boolean; followRotation?: boolean; pointerOnly?: boolean;
  trackingRegion?: HTMLElement; trackingScope?: 'region' | 'page'; displaySize?: number;
  sampleModifier?: (sample: Sample, elapsed: number) => Sample;
  onComplete?: () => void; onError?: () => void;
}

/** One renderer; no frame callbacks or pointer listeners while hidden. */
export function createCharacter(target: HTMLElement, definition: Definition, options: CharacterOptions = {}) {
  const canvas = document.createElement('canvas')
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:pan-y;'
  canvas.setAttribute('aria-hidden', 'true')
  const renderer = new CharacterRenderer(canvas, { width: target.clientWidth || 256, height: target.clientHeight || 256, displaySize: options.displaySize, framing: 'character' })
  target.appendChild(canvas)
  let animation = options.animation ?? 'idle', elapsed = Math.max(0, options.initialTime ?? 0), last = 0, raf = 0
  let visible = false, destroyed = false, playing = true, tracking = false
  let gaze = centeredGaze(), goal = centeredGaze()
  const region = options.trackingScope === 'page' ? target.ownerDocument.documentElement : options.trackingRegion ?? target
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const coarse = window.matchMedia('(pointer: coarse)')
  const canRun = () => !destroyed && visible && !document.hidden && !reduced.matches
  let transition: { from: Sample; seconds: number; startedAt: number } | undefined
  let sampleModifier = options.sampleModifier
  function baseSample(): Sample {
    const next = sampleDefinition(definition, animation, elapsed)
    if (!transition) return next
    const transitionElapsed = elapsed - transition.startedAt
    if (transitionElapsed >= transition.seconds || reduced.matches) {
      transition = undefined
      return next
    }
    const { from, seconds } = transition
    const progress = Math.max(0, transitionElapsed) / seconds
    const t = progress * progress * (3 - 2 * progress)
    return {
      ...next,
      pose: mixPose(from.pose, next.pose, t),
      faceLayers: mixFaceLayers(from.faceLayers ?? faceLayers(from.pose), next.faceLayers ?? faceLayers(next.pose), t),
      blink: from.blink + (next.blink - from.blink) * t,
      bob: from.bob + (next.bob - from.bob) * t,
      breathe: from.breathe + (next.breathe - from.breathe) * t,
    }
  }
  function currentSample(): Sample {
    const resolved = baseSample()
    return sampleModifier && !reduced.matches ? sampleModifier(resolved, elapsed) : resolved
  }
  const render = () => renderer.render({ ...definition.character, followCursor: options.followCursor !== false, followRotation: options.followRotation !== false }, currentSample(), { cursor: gaze, reducedMotion: reduced.matches }, gaze)
  // easeGaze snaps to the exact goal. A pointer-only portrait can then sleep until the next movement.
  const needsFrame = () => !options.pointerOnly || gaze.x !== goal.x || gaze.y !== goal.y
  function setGoal(next: typeof goal) {
    goal = next
    if (!raf) sync()
  }
  const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') setGoal(pointerGaze(event, target.getBoundingClientRect())) }
  const leave = () => setGoal(centeredGaze())
  function track(enabled: boolean) {
    if (tracking === enabled) return
    tracking = enabled
    if (enabled) { region.addEventListener('pointermove', pointer, { passive: true }); region.addEventListener('pointerleave', leave) }
    else { region.removeEventListener('pointermove', pointer); region.removeEventListener('pointerleave', leave); goal = centeredGaze() }
  }
  function sync() {
    cancelAnimationFrame(raf); raf = 0
    track(canRun() && !coarse.matches && (options.followCursor !== false || options.followRotation !== false))
    if (canRun() && playing && needsFrame()) { last = performance.now(); raf = requestAnimationFrame(frame) }
  }
  function frame(now: number) {
    if (!canRun()) { sync(); return }
    const seconds = Math.min((now - last) / 1000, .1); last = now
    if (!options.pointerOnly) elapsed += seconds
    gaze = easeGaze(gaze, goal, seconds, false)
    try { render() } catch { playing = false; sync(); options.onError?.(); return }
    const selected = definition.animations.find(a => a.id === animation)
    if (selected && !selected.loop && elapsed * definition.character.speed >= animationDuration(selected)) {
      animation = 'idle'; elapsed = 0; options.onComplete?.()
    }
    raf = needsFrame() ? requestAnimationFrame(frame) : 0
  }
  function renderSafely() {
    if (destroyed) return
    try { render() } catch { playing = false; sync(); options.onError?.() }
  }
  // Both observers are constructed inside the guarded block below: the renderer
  // and its canvas already exist by then, so a missing observer must release
  // them through destroy() rather than leak a WebGL context behind a fallback.
  let resize: ResizeObserver | null = null, intersection: IntersectionObserver | null = null
  const contextLost = (event: Event) => { event.preventDefault(); playing = false; sync(); options.onError?.() }
  function destroy() {
    if (destroyed) return
    destroyed = true; sync(); resize?.disconnect(); intersection?.disconnect()
    document.removeEventListener('visibilitychange', sync); reduced.removeEventListener('change', sync); coarse.removeEventListener('change', sync)
    canvas.removeEventListener('webglcontextlost', contextLost); renderer.dispose(); canvas.remove()
  }
  try {
    resize = new ResizeObserver(() => {
      try { renderer.resize(target.clientWidth || 256, target.clientHeight || 256, options.displaySize); if (visible) renderSafely() }
      catch { playing = false; sync(); options.onError?.() }
    })
    intersection = new IntersectionObserver(entries => { visible = entries[0]?.isIntersecting ?? false; sync() })
    resize.observe(target); intersection.observe(target)
    document.addEventListener('visibilitychange', sync); reduced.addEventListener('change', sync); coarse.addEventListener('change', sync)
    canvas.addEventListener('webglcontextlost', contextLost)
    render()
  } catch (error) { destroy(); throw error }

  return {
    setAnimation(id: string, transitionSeconds = 0, startTime = 0) {
      if (animation === id) return
      const nextElapsed = Math.max(0, startTime)
      transition = !options.pointerOnly && transitionSeconds > 0 && playing && canRun()
        ? { from: baseSample(), seconds: transitionSeconds, startedAt: nextElapsed }
        : undefined
      animation = id; elapsed = nextElapsed; renderSafely()
    },
    setDefinition(value: Definition) { definition = value; renderSafely() },
    setSampleModifier(modifier?: (sample: Sample, elapsed: number) => Sample) { sampleModifier = modifier; renderSafely() },
    seek(seconds: number) { elapsed = Math.max(0, seconds); renderSafely() },
    pause() { playing = false; sync() },
    play() { playing = true; sync() },
    destroy,

  }
}
