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
const LYRIC_SPRING = { stiffness: 140, damping: 21.3, step: 1 / 240 };
// During playback, the lines behind the move (below the active cue when moving forward) start one
// step later per line, so the list flows instead of sliding as one block.
const LYRIC_STAGGER = { step: 40, lines: 4 };
// A cue change of more than this many lines is a seek: jump straight to the new cue instead of
// sweeping past every line in between.
const LYRIC_MAX_SLIDE = 2;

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
let activeLine = -1;
let activeTop = 0; // Last translation target; resizes re-align only when the layout moves it.
let lineSprings = []; // Per <li>: the list translation that line is drawn at.
let lineOffsets = []; // Per <li>: the offset last written, relative to the active line.
const highlightSpring = createSpring(0); // The active cue's height in px.
let highlightLineHeight = 1;
let highlightScale = 1;
let lyricFrame = 0;
let lyricFrameTime = 0;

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
    lineSprings = items.map(() => createSpring(0));
    lineOffsets = items.map(() => 0);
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
    // The shared translation cancels out, and the cue's own stagger offset is left out so only its
    // place in the layout counts. Fractional coordinates avoid rounded-pixel jumps.
    const cue = current.getBoundingClientRect();
    const list = lyricList.getBoundingClientRect();
    const cueTop = cue.top - list.top - (lineOffsets[activeLine] || 0);
    return Math.max(0, cueTop - anchorTop + (cue.height - cueHeight) / 2);
}

function createSpring(value) {
    return { value, velocity: 0, target: value, nextTarget: null, nextAt: 0 };
}

function snapSpring(spring, value) {
    spring.value = spring.target = value;
    spring.velocity = 0;
    spring.nextTarget = null;
}

// Advances a spring by dt seconds and reports whether it is still moving.
function stepSpring(spring, dt, now) {
    if (spring.nextTarget !== null && now >= spring.nextAt) {
        spring.target = spring.nextTarget;
        spring.nextTarget = null;
    }
    // Semi-implicit Euler in small substeps stays stable and close to the exact curve at any frame rate.
    const steps = Math.ceil(dt / LYRIC_SPRING.step);
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
        spring.velocity += (LYRIC_SPRING.stiffness * (spring.target - spring.value)
            - LYRIC_SPRING.damping * spring.velocity) * h;
        spring.value += spring.velocity * h;
    }
    if (Math.abs(spring.target - spring.value) < .05 && Math.abs(spring.velocity) < 1) {
        spring.value = spring.target;
        spring.velocity = 0;
    }
    return spring.nextTarget !== null || spring.value !== spring.target;
}

// The list carries the active cue's position; only lines that lag behind it get their own offset.
function applyLyricPositions() {
    const items = lyricList.children;
    const reference = lineSprings[Math.max(activeLine, 0)]?.value ?? 0;
    lyricList.style.transform = `translate3d(0, ${-reference}px, 0)`;
    lineSprings.forEach((spring, i) => {
        const offset = Math.abs(reference - spring.value) < .01 ? 0 : reference - spring.value;
        if (offset === lineOffsets[i]) return;
        lineOffsets[i] = offset;
        items[i].style.transform = offset ? `translate3d(0, ${offset}px, 0)` : "";
    });
    const scale = highlightSpring.value / highlightLineHeight;
    if (scale !== highlightScale) {
        highlightScale = scale;
        lyricViewport.style.setProperty("--lyric-highlight-scale", scale);
    }
}

function runLyricFrame(now) {
    const dt = Math.max(0, now - lyricFrameTime) / 1000;
    lyricFrameTime = now;
    const springs = [...lineSprings, highlightSpring];
    let moving = false;
    // After a long stall (e.g. a hidden tab), finish the move instead of replaying it late.
    if (dt > .25) springs.forEach((spring) => snapSpring(spring, spring.nextTarget ?? spring.target));
    else for (const spring of springs) moving = stepSpring(spring, dt, now) || moving;
    applyLyricPositions();
    lyricFrame = moving ? requestAnimationFrame(runLyricFrame) : 0;
}

function startLyricFrames() {
    if (lyricFrame) return;
    lyricFrameTime = performance.now();
    lyricFrame = requestAnimationFrame(runLyricFrame);
}

// The highlight stays on the anchor slot and resizes to a wrapped cue on its own spring, which
// starts with the active cue's move so the two stay in step.
function updateLyricHighlight(instant) {
    const current = lyricList.children[activeLine];
    const wasShown = lyricViewport.classList.contains("has-active-line");
    lyricViewport.classList.toggle("has-active-line", Boolean(current));
    if (!current) return;
    highlightLineHeight = parseFloat(getComputedStyle(current).minHeight) || current.offsetHeight || 1;
    const height = current.getBoundingClientRect().height;
    // A highlight that is fading in starts at its final size.
    if (instant || !wasShown) snapSpring(highlightSpring, height);
    else highlightSpring.target = height;
}

function scrollToActiveLine(behavior, previousLine = activeLine) {
    const top = getActiveTop();
    const instant = behavior === "instant" || lyricMotion.matches || document.hidden
        || Math.abs(activeLine - previousLine) > LYRIC_MAX_SLIDE;
    const direction = Math.sign(top - activeTop);
    const now = performance.now();
    activeTop = top;
    lineSprings.forEach((spring, i) => {
        if (instant) return snapSpring(spring, top);
        // How many lines this one trails the active cue by, in the direction of the move.
        const behind = (i - activeLine) * direction;
        if (behind > 0) {
            spring.nextTarget = top;
            spring.nextAt = now + Math.min(behind, LYRIC_STAGGER.lines) * LYRIC_STAGGER.step;
        } else {
            spring.target = top;
            spring.nextTarget = null;
        }
    });
    updateLyricHighlight(instant);
    applyLyricPositions();
    if (!instant) startLyricFrames();
}

function syncLyrics(time, behavior = "auto") {
    if (!Number.isFinite(time)) return;

    let nextLine = lyrics.length - 1;
    while (nextLine >= 0 && lyrics[nextLine].time > time) {
        nextLine--;
    }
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
    const resized = current && Math.abs(current.getBoundingClientRect().height - highlightSpring.target) >= .5;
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
    renderLyrics(player?.getCurrentTime?.() ?? 0);
}

// canaria.js reports the saved choice once the page is parsed, then every change.
document.addEventListener("canaria:langchange", (event) => applyLang(event.detail.lang));

selectTrack(tracks[0]);
// Without the shared script, show the default lyrics right away.
if (!window.Canaria) applyLang(currentLang);

window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player("ytplayer", {
        videoId: currentTrack.videoId,
        // rel: 0 limits related videos (pause and end screens) to the playing video's channel.
        playerVars: { playsinline: 1, rel: 0 },
        events: {
            onReady({ target }) {
                target.getIframe().classList.add("player-ready");
                videoFallback.hidden = true;
                target.playVideo();
                setInterval(() => syncLyrics(target.getCurrentTime()), 100);
            },
            onStateChange({ target, data }) {
                if (data === YT.PlayerState.ENDED) {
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
                target.getIframe().classList.remove("player-ready");
                videoFallback.hidden = false;
            }
        }
    });
};

const youtubeApi = document.createElement("script");
youtubeApi.src = "https://www.youtube.com/iframe_api";
document.head.append(youtubeApi);
