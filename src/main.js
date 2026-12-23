const tracks = [
    { videoId: videoID1, lyrics: { "zh-Hant": lyricZH1, ja: lyric1 } },
    { videoId: videoID2, lyrics: { "zh-Hant": lyricZH2, ja: lyric2 } },
];

const lyricViewport = document.querySelector(".bg");
const lyricList = document.createElement("ul");
lyricViewport.append(lyricList);
const lyricMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
// Each line moves on its own spring: it starts from rest instead of at full speed, and a cue that
// arrives mid-move keeps the current speed instead of restarting a curve. A damping ratio of 0.9
// settles in about half a second without a visible overshoot.
// The whole curve is worked out when the cue changes and played as a transform animation, so the
// browser can keep it smooth while the page is busy (e.g. with the video player).
const LYRIC_SPRING = { stiffness: 140, damping: 21.3, step: 1 / 240, stepsPerFrame: 4, maxFrames: 180 };
// Start the move just before the cue. The spring crosses halfway after 131 ms, plus a frame
// to start painting. This is wall time, so convert it to video time at the current speed.
const LYRIC_LEAD = 0.15;
// During playback, the lines behind the move (below the active cue when moving forward) start one
// step later per line, so the list flows instead of sliding as one block.
const LYRIC_STAGGER = { step: 40, lines: 4 };
// A cue change of more than this many lines is a seek: jump straight to the new cue instead of
// sweeping past every line in between.
const LYRIC_MAX_SLIDE = 2;
// Only lines this close to the active cue can be seen during a move; the rest jump into place unseen.
const LYRIC_MOVE_RANGE = 7;

// Some in-app browsers (e.g. Facebook on iOS) resize svh with their toolbar, which would move the page
// mid-scroll. On touch devices, keep the hero's height once the reader has scrolled, until the width
// changes (rotation, split view).
const hero = document.querySelector(".hero");
if (window.matchMedia("(hover: none) and (pointer: coarse)").matches) {
    let heroWidth = 0;
    let hasScrolled = false;
    const lockHeroHeight = () => {
        hasScrolled ||= window.scrollY > 0;
        if (hasScrolled && window.innerWidth === heroWidth) return;
        heroWidth = window.innerWidth;
        hero.style.minHeight = "";
        hero.style.minHeight = getComputedStyle(hero).minHeight;
    };
    lockHeroHeight();
    window.addEventListener("resize", lockHeroHeight);
    window.addEventListener("scroll", () => { hasScrolled = true; }, { once: true, passive: true });
}

const videoFallback = document.querySelector(".video-fallback");
const videoPoster = document.createElement("img");
videoPoster.className = "video-poster";
videoPoster.alt = "";
videoFallback.prepend(videoPoster);

let player;
let currentTrack;
// The lyric language comes from the shared language menu (canaria.js, data-lang-scope="content").
let currentLang = "zh-Hant";
let lyrics = [];
let lyricTime = 0; // Keep the same position when rebuilding the list in another language.
let activeLine = -1;
let activeTop = 0; // Last translation target; resizes re-align only when the layout moves it.
let lineMoves = new Map(); // <li> → its running move, as an offset in px from its settled place.
let highlightMove = null; // The highlight's running move, as its height in px.
let highlightHeight = 0; // The height the highlight settles at.

function parseLyrics(source) {
    const lines = [];
    for (const line of source.split("\n")) {
        const cues = [...line.matchAll(/\[(\d{2}):(\d{2})[.:](\d{2})\]/g)];
        const content = line.replace(/\[\d{2}:\d{2}[.:]\d{2}\]/g, "").trim();
        for (const [, minutes, seconds, hundredths] of cues) {
            lines.push({
                time: Number(minutes) * 60 + Number(seconds) + Number(hundredths) / 100,
                content
            });
        }
    }
    return lines.sort((a, b) => a.time - b.time);
}

function renderLyrics(time = 0) {
    lyrics = parseLyrics(currentTrack.lyrics[currentLang]);
    lyricList.lang = currentLang;
    const items = lyrics.map(({ content }) => {
        const item = document.createElement("li");
        item.textContent = content;
        return item;
    });
    lyricList.replaceChildren(...items);
    lineMoves.forEach(({ animation }) => animation.cancel());
    lineMoves.clear();
    activeLine = -1;
    scrollToActiveLine("instant");
    syncLyrics(time, "instant");
}

function getActiveTop() {
    const current = lyricList.children[activeLine];
    if (!current) return 0;
    // Center the active cue on the anchor slot, where the list's top padding places the first cue.
    // Centering (not bottom-aligning) keeps wrapped cues from hiding the previous line.
    const anchorTop = parseFloat(getComputedStyle(lyricList).paddingTop) || 0;
    const cueHeight = parseFloat(getComputedStyle(current).minHeight) || 0;
    // The shared translation cancels out, and the cue's own running move is left out so only its
    // place in the layout counts. Fractional coordinates avoid rounded-pixel jumps.
    const cue = current.getBoundingClientRect();
    const list = lyricList.getBoundingClientRect();
    const transform = lineMoves.has(current) ? getComputedStyle(current).transform : "none";
    const offset = transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
    const cueTop = cue.top - list.top - offset;
    return Math.max(0, cueTop - anchorTop + (cue.height - cueHeight) / 2);
}

// Returns the spring's { value, velocity } once per 1/60 s until it settles. It heads for `from`
// during the delay (ms), then for `to`.
function getSpringPath({ value, velocity }, from, to, delay = 0) {
    const { stiffness, damping, step, stepsPerFrame, maxFrames } = LYRIC_SPRING;
    const path = [{ value, velocity }];
    for (let i = 0; path.length < maxFrames; i++) {
        const waiting = i * step * 1000 < delay;
        // Semi-implicit Euler in small steps stays stable and close to the exact curve.
        velocity += (stiffness * ((waiting ? from : to) - value) - damping * velocity) * step;
        value += velocity * step;
        if ((i + 1) % stepsPerFrame) continue;
        path.push({ value, velocity });
        if (!waiting && Math.abs(to - value) < .05 && Math.abs(velocity) < 1) break;
    }
    path.push({ value: to, velocity: 0 });
    return path;
}

function playMove(element, path, toTransform, options) {
    const animation = element.animate(path.map(({ value }) => ({ transform: toTransform(value) })), {
        duration: (path.length - 1) * LYRIC_SPRING.step * LYRIC_SPRING.stepsPerFrame * 1000,
        ...options
    });
    return { animation, path };
}

// Where a move is right now, so the next one can continue from it; `rest` when none is running.
function getMoveState(move, rest) {
    if (!move || move.animation.playState !== "running") return { value: rest, velocity: 0 };
    const frame = (move.animation.currentTime ?? 0) / (LYRIC_SPRING.step * LYRIC_SPRING.stepsPerFrame * 1000);
    const index = Math.min(Math.floor(frame), move.path.length - 2);
    const part = Math.min(frame - index, 1);
    const [a, b] = [move.path[index], move.path[index + 1]];
    return {
        value: a.value + (b.value - a.value) * part,
        velocity: a.velocity + (b.velocity - a.velocity) * part
    };
}

// The highlight stays on the anchor slot and resizes to a wrapped cue on its own spring, which
// starts with the active cue's move so the two stay in step.
function updateLyricHighlight(instant) {
    const current = lyricList.children[activeLine];
    const wasShown = lyricViewport.classList.contains("has-active-line");
    lyricViewport.classList.toggle("has-active-line", Boolean(current));
    if (!current) return;
    const lineHeight = parseFloat(getComputedStyle(current).minHeight) || current.offsetHeight || 1;
    const height = current.getBoundingClientRect().height;
    const state = getMoveState(highlightMove, highlightHeight);
    highlightMove?.animation.cancel();
    highlightMove = null;
    highlightHeight = height;
    lyricViewport.style.setProperty("--lyric-highlight-scale", height / lineHeight);
    // A highlight that is fading in starts at its final size.
    if (instant || !wasShown || (Math.abs(state.value - height) < .05 && Math.abs(state.velocity) < 1)) return;
    highlightMove = playMove(lyricViewport, getSpringPath(state, height, height),
        (value) => `scaleY(${value / lineHeight})`, { pseudoElement: "::before" });
}

function scrollToActiveLine(behavior, previousLine = activeLine) {
    const top = getActiveTop();
    const instant = behavior === "instant" || lyricMotion.matches || document.hidden
        || Math.abs(activeLine - previousLine) > LYRIC_MAX_SLIDE;
    const distance = top - activeTop;
    const direction = Math.sign(distance);
    const items = lyricList.children;
    const states = new Map();
    if (!instant) {
        const last = Math.min(items.length - 1, activeLine + LYRIC_MOVE_RANGE);
        for (let i = Math.max(0, activeLine - LYRIC_MOVE_RANGE); i <= last; i++) {
            states.set(i, getMoveState(lineMoves.get(items[i]), 0));
        }
    }
    lineMoves.forEach(({ animation }) => animation.cancel());
    lineMoves.clear();
    activeTop = top;
    // The list jumps to its settled place, and each line starts offset by the same distance, so
    // nothing appears to move until the lines spring back to an offset of 0.
    lyricList.style.transform = `translate3d(0, ${-top}px, 0)`;
    states.forEach(({ value, velocity }, i) => {
        const start = { value: value + distance, velocity };
        if (Math.abs(start.value) < .05 && Math.abs(velocity) < 1) return;
        // How many lines this one trails the active cue by, in the direction of the move.
        const behind = Math.max(0, (i - activeLine) * direction);
        const delay = Math.min(behind, LYRIC_STAGGER.lines) * LYRIC_STAGGER.step;
        lineMoves.set(items[i], playMove(items[i], getSpringPath(start, distance, 0, delay),
            (offset) => `translate3d(0, ${offset}px, 0)`));
    });
    updateLyricHighlight(instant);
}

function syncLyrics(time, behavior = "auto") {
    if (!Number.isFinite(time)) return;
    lyricTime = time;

    // Most frames stay within the same cue. Walk in either direction for playback and seeks.
    let nextLine = activeLine;
    while (nextLine >= 0 && lyrics[nextLine].time > time) nextLine--;
    while (lyrics[nextLine + 1]?.time <= time) nextLine++;
    if (nextLine === activeLine) return;

    const previousLine = activeLine;
    const previous = lyricList.children[previousLine];
    previous?.classList.remove("active");
    previous?.removeAttribute("aria-current");
    activeLine = nextLine;

    const current = lyricList.children[activeLine];
    current?.classList.add("active");
    current?.setAttribute("aria-current", "true");
    scrollToActiveLine(behavior, previousLine);
}

// syncLyrics only scrolls when the cue changes, so re-align when the layout moves the active cue
// (e.g. lines above it re-wrap) or changes its height, even while paused. Comparing with the last
// targets leaves the cue-change animation alone.
function realignActiveLine() {
    const current = lyricList.children[activeLine];
    const resized = current && Math.abs(current.getBoundingClientRect().height - highlightHeight) >= .5;
    if (resized || Math.abs(getActiveTop() - activeTop) >= 1) scrollToActiveLine("instant");
}

const lyricResizeObserver = new ResizeObserver(realignActiveLine);
lyricResizeObserver.observe(lyricViewport);
lyricResizeObserver.observe(lyricList);
// A font swap can re-wrap lines while the list keeps the same total height, which the observer misses.
document.fonts.addEventListener("loadingdone", realignActiveLine);
lyricMotion.addEventListener("change", () => scrollToActiveLine("instant"));

function selectTrack(track) {
    currentTrack = track;
    const { videoId } = currentTrack;
    videoFallback.href = `https://www.youtube.com/watch?v=${videoId}`;
    const posterUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    if (videoPoster.src !== posterUrl) {
        videoPoster.hidden = true;
        videoPoster.src = posterUrl;
    }
}

videoPoster.addEventListener("load", () => {
    videoPoster.hidden = false;
});

function applyLang(lang) {
    if (!currentTrack.lyrics[lang]) return;
    currentLang = lang;
    renderLyrics(lyricTime);
}

// canaria.js reports the saved choice once the page is parsed, then every change.
document.addEventListener("canaria:langchange", (event) => applyLang(event.detail.lang));

selectTrack(tracks[0]);
// Without the shared script, show the default lyrics right away.
if (!window.Canaria) applyLang(currentLang);

window.onYouTubeIframeAPIReady = function () {
    let frame = null;
    let pausedTimer;
    function stopLyricSync() {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        clearInterval(pausedTimer);
    }

    function syncPlayingLyrics() {
        const lead = lyricMotion.matches ? 0 : LYRIC_LEAD * player.getPlaybackRate();
        syncLyrics(player.getCurrentTime() + lead);
        frame = requestAnimationFrame(syncPlayingLyrics);
    }

    player = new YT.Player("ytplayer", {
        videoId: currentTrack.videoId,
        // rel: 0 limits related videos (pause and end screens) to the playing video's channel.
        playerVars: { playsinline: 1, rel: 0 },
        events: {
            onReady({ target }) {
                target.getIframe().classList.add("player-ready");
                videoFallback.hidden = true;
                target.playVideo();
            },
            onStateChange({ target, data }) {
                stopLyricSync();
                if (data === YT.PlayerState.PLAYING) {
                    syncPlayingLyrics();
                } else if (data === YT.PlayerState.PAUSED) {
                    // Seeking while paused can change the time without another state event.
                    const syncPaused = () => syncLyrics(target.getCurrentTime(), "instant");
                    syncPaused();
                    pausedTimer = setInterval(syncPaused, 200);
                } else if (data === YT.PlayerState.ENDED) {
                    selectTrack(tracks[Math.floor(Math.random() * tracks.length)]);
                    renderLyrics();
                    target.loadVideoById(currentTrack.videoId);
                }
            },
            // The page shows its own lyrics, so switch off YouTube's default caption track each time
            // the captions module loads (once per video). Viewers can still turn CC back on.
            onApiChange({ target }) {
                if (target.getOptions().includes("captions")) {
                    target.setOption("captions", "track", {});
                }
            },
            onError({ target }) {
                stopLyricSync();
                target.getIframe().classList.remove("player-ready");
                videoFallback.hidden = false;
            }
        }
    });
};

const youtubeApi = document.createElement("script");
youtubeApi.src = "https://www.youtube.com/iframe_api";
document.head.append(youtubeApi);
