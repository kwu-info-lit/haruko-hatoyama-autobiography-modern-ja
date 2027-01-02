import { Book } from './lib/epub.js'
import { Pager } from './lib/pager.js'
import { SearchIndex } from './lib/search.js'

const BOOK_URL = 'book.epub'
const STORAGE_KEY = 'hatoyama-modern-ja-reader:v1'
const SETTINGS_VERSION = 2
const FONT_SIZES = [14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28, 32]
const LINE_HEIGHTS = { tight: 1.75, normal: 1.95, loose: 2.25 }
const VALID_LINE_HEIGHTS = new Set(Object.keys(LINE_HEIGHTS))
const VALID_FONTS = new Set(['mincho', 'gothic'])
const VALID_WRITING = new Set(['vertical', 'horizontal'])
const VALID_RUBY = new Set(['on', 'off'])
const VALID_THEMES = new Set(['auto', 'light', 'sepia', 'dark'])
const MAX_BOOKMARKS = 200

const $ = selector => document.querySelector(selector)

// ---- persisted state ------------------------------------------------------

const storage = {
    load() {
        try {
            const raw = JSON.parse(localStorage.getItem(STORAGE_KEY))
            return raw && typeof raw === 'object' ? raw : {}
        } catch {
            return {}
        }
    },
    save(data) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
        } catch { /* storage unavailable (private mode etc.) */ }
    },
}

function defaultSettings() {
    return {
        fontSize: matchMedia('(max-width: 640px)').matches ? 17 : 19,
        lineHeight: 'normal',
        font: 'mincho',
        writing: 'vertical',
        ruby: 'on',
        theme: 'sepia',
    }
}

function sanitizeUserSettings(raw, version) {
    const s = raw && typeof raw === 'object' ? raw : {}
    const out = {}
    if (FONT_SIZES.includes(s.fontSize)) out.fontSize = s.fontSize
    if (VALID_LINE_HEIGHTS.has(s.lineHeight)) out.lineHeight = s.lineHeight
    if (VALID_FONTS.has(s.font)) out.font = s.font
    if (VALID_WRITING.has(s.writing)) out.writing = s.writing
    if (VALID_RUBY.has(s.ruby)) out.ruby = s.ruby
    if (VALID_THEMES.has(s.theme)) out.theme = s.theme

    // v1 persisted every setting (including defaults) on initial load, with 'auto' as the theme default.
    // Drop entries matching the v1 defaults so returning visitors receive the 'sepia' default without
    // losing any settings they explicitly customized.
    if (version < 2) {
        const defaults = defaultSettings()
        for (const [key, value] of Object.entries(defaults)) {
            if (out[key] === value) delete out[key]
        }
        if (out.theme === 'auto') delete out.theme
    }
    return out
}

function sanitizeAnchor(raw) {
    if (!raw || typeof raw !== 'object') return null
    const block = Number.isInteger(raw.block) && raw.block >= 0 ? raw.block : 0
    const offset = Number.isInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0
    return { block, offset }
}

function sanitizeBookmarks(raw) {
    if (!Array.isArray(raw)) return []
    const seen = new Set()
    const out = []
    for (const item of raw) {
        if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path) continue
        const anchor = sanitizeAnchor(item.anchor)
        if (!anchor) continue
        const id = typeof item.id === 'string' && item.id && !seen.has(item.id)
            ? item.id : `bm-${out.length}-${anchor.block}-${anchor.offset}`
        seen.add(id)
        out.push({
            id,
            path: item.path,
            anchor,
            chapter: typeof item.chapter === 'string' ? item.chapter.slice(0, 80) : '',
            subheading: typeof item.subheading === 'string' ? item.subheading.slice(0, 80) : '',
            excerpt: typeof item.excerpt === 'string' ? item.excerpt.slice(0, 120) : '',
            createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
        })
        if (out.length >= MAX_BOOKMARKS) break
    }
    return out
}

const saved = storage.load()
const savedVersion = Number.isInteger(saved.settingsVersion) ? saved.settingsVersion : 1
const userSettings = sanitizeUserSettings(saved.settings, savedVersion)
const settings = { ...defaultSettings(), ...userSettings }
let position = saved.position && typeof saved.position.path === 'string'
    ? { path: saved.position.path, anchor: sanitizeAnchor(saved.position.anchor) } : null
let bookmarks = sanitizeBookmarks(saved.bookmarks)

let persistTimer
const persistNow = () => {
    clearTimeout(persistTimer)
    storage.save({
        settingsVersion: SETTINGS_VERSION,
        settings: userSettings,
        position,
        bookmarks,
    })
}
const persist = () => {
    clearTimeout(persistTimer)
    persistTimer = setTimeout(persistNow, 300)
}
addEventListener('pagehide', persistNow)

// ---- loading ---------------------------------------------------------------

const loader = {
    progress(fraction) {
        $('#loader-progress').style.width = `${Math.round(Math.min(1, fraction) * 100)}%`
    },
    message(text) {
        $('#loader-message').textContent = text
    },
    fail(error) {
        console.error(error)
        this.message(`読み込みに失敗しました。${error?.message ?? ''}`)
        $('#loader-retry').hidden = false
    },
    done() {
        $('#loader').classList.add('done')
    },
}

async function fetchWithProgress(url, onProgress) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length')) || 0
    if (!response.body || !total) return response.arrayBuffer()
    const reader = response.body.getReader()
    const chunks = []
    let received = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        received += value.length
        onProgress(received / total)
    }
    const buffer = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) {
        buffer.set(chunk, offset)
        offset += chunk.length
    }
    return buffer.buffer
}

// ---- app -------------------------------------------------------------------

class App {
    book
    pager
    index = null
    weights = []
    chromeVisible = false
    #tocTab = 'toc'
    #searchQuery = ''
    #searchHits = []
    #searchTotal = 0
    #searchHitIndex = -1
    #searchButtons = []
    #searchNavToken = 0

    async start() {
        this.applySettings({ relayout: false, save: false })
        loader.message('本を読み込んでいます…')
        const buffer = await fetchWithProgress(BOOK_URL, f => loader.progress(f * .8))
        loader.message('書体を準備しています…')
        this.book = await Book.open(buffer)
        loader.progress(.88)
        this.#injectBookStyles()
        await this.book.loadFonts().catch(e => console.warn('Font loading failed', e))
        loader.progress(1)

        this.weights = this.book.spine.map((s, i) => i === 0 ? 0 : s.size)
        this.pager = new Pager({
            stage: $('#stage'),
            viewport: $('#viewport'),
            content: $('#content'),
            book: this.book,
        })
        this.pager.vertical = settings.writing === 'vertical'
        this.pager.addEventListener('relocate', e => this.#onRelocate(e.detail))

        this.#renderMetadata()
        this.#renderBookmarks()
        this.#bindNavigation()
        this.#bindPanels()
        this.#bindSettings()
        this.#bindSearch()

        await this.#restorePosition()
        loader.done()
        this.#buildIndex()
    }

    // ---- setup ----------------------------------------------------------

    #injectBookStyles() {
        const style = document.createElement('style')
        style.textContent = `@layer book {\n${this.book.css}\n}`
        document.head.prepend(style)
    }

    #renderMetadata() {
        const { metadata, spine, toc } = this.book
        const title = metadata.title || '無題'
        const author = metadata.creators.map(c => c.name.replace(/\s+/g, '')).join('、')
        document.title = author ? `${title} — ${author}` : title
        $('#book-title').textContent = $('#card-title').textContent = title
        $('#book-author').textContent = $('#card-author').textContent = author

        if (this.book.coverPath)
            this.book.resourceURL(this.book.coverPath).then(url => $('#cover-thumb').src = url)

        const list = $('#toc-list')
        const build = (items, parent) => {
            for (const item of items) {
                const li = document.createElement('li')
                const row = document.createElement('div')
                row.className = 'toc-row'
                const a = document.createElement('a')
                a.href = '#'
                const [, num, rest] = item.label.match(/^([一二三四五六七八九〇十]+)\s+(.+)$/) ?? []
                if (num) {
                    const n = document.createElement('span')
                    n.className = 'toc-num'
                    n.textContent = num
                    a.append(n, rest)
                } else a.textContent = item.label
                a.dataset.path = item.path ?? ''
                a.addEventListener('click', e => {
                    e.preventDefault()
                    this.closePanels()
                    this.goToPath(item.path, item.fragment)
                })
                row.append(a)
                li.append(row)
                if (item.children.length) {
                    const ol = document.createElement('ol')
                    build(item.children, ol)
                    li.append(ol)
                }
                parent.append(li)
            }
        }
        build(toc, list)

        const credits = $('#credits')
        for (const c of metadata.contributors) {
            const li = document.createElement('li')
            li.textContent = c.name
            credits.append(li)
        }
        credits.closest('details').hidden = !metadata.contributors.length
        // Keep spine titles for sections missing from the TOC.
        spine.forEach((s, i) => s.title ??= i === 0 ? '表紙' : '')
    }

    async #enhanceTocWithSubheadings() {
        const anchors = document.querySelectorAll('#toc-list > li > .toc-row > a[data-path]')
        for (const a of anchors) {
            const li = a.closest('li')
            if (li.querySelector('ol')) continue
            const sectionIndex = this.book.spineIndexOf(a.dataset.path)
            if (sectionIndex < 0) continue
            const headings = await this.book.sectionHeadings(sectionIndex)
            if (!headings.length) continue

            const subId = `toc-sub-${sectionIndex}`
            const toggle = document.createElement('button')
            toggle.className = 'toc-toggle'
            toggle.type = 'button'
            toggle.setAttribute('aria-expanded', 'false')
            toggle.setAttribute('aria-controls', subId)
            toggle.setAttribute('aria-label', `${a.textContent.trim()}の小見出しを開く`)
            toggle.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-right"/></svg>'

            const sub = document.createElement('ol')
            sub.id = subId
            sub.className = 'toc-sublist'
            sub.hidden = true

            const hasH2 = headings.some(h => h.level === 2)
            for (const h of headings) {
                const subLi = document.createElement('li')
                const subA = document.createElement('a')
                subA.href = '#'
                if (hasH2 && h.level === 3) subA.className = 'toc-level-3'
                subA.dataset.section = String(sectionIndex)
                subA.dataset.block = String(h.block)
                subA.textContent = h.label
                subA.addEventListener('click', e => {
                    e.preventDefault()
                    this.closePanels()
                    this.goToBlock(sectionIndex, h.block)
                })
                subLi.append(subA)
                sub.append(subLi)
            }

            toggle.addEventListener('click', () => {
                const expanded = sub.hidden
                sub.hidden = !expanded
                toggle.setAttribute('aria-expanded', String(expanded))
                toggle.setAttribute('aria-label', `${a.textContent.trim()}の小見出しを${expanded ? '閉じる' : '開く'}`)
            })

            a.parentElement.append(toggle)
            li.append(sub)
        }
        this.#syncTocCurrent()
    }

    async #restorePosition() {
        const index = position ? this.book.spineIndexOf(position.path) : -1
        if (index >= 0) await this.pager.display(index, position.anchor ? { anchor: position.anchor } : { page: 0 })
        else {
            await this.pager.display(0)
            const touch = matchMedia('(pointer: coarse)').matches
            this.toast(touch
                ? '左右をタップ・スワイプでページをめくれます'
                : '← → キー・クリック・ホイールでページをめくれます', 5000)
        }
    }

    async #buildIndex() {
        try {
            this.index = await SearchIndex.build(this.book)
            this.weights = this.index.lengths.map((n, i) => i === 0 ? 0 : Math.max(n, 1))
            // Only show the ruby display setting when the EPUB actually contains ruby markup.
            $('#setting-ruby').hidden = !this.index.hasRuby
            this.#updateProgress()
            if (!$('#search-panel').hidden) this.runSearch()
            await this.#enhanceTocWithSubheadings()
        } catch (e) {
            console.error('Indexing failed', e)
        }
    }

    // ---- navigation -----------------------------------------------------

    async goToPath(path, fragment) {
        const index = this.book.spineIndexOf(path)
        if (index < 0) return
        this.#dismissToast()
        this.#clearHighlight()
        await this.pager.display(index, fragment ? { fragment } : { page: 0 })
    }

    async goToBlock(section, block) {
        this.#dismissToast()
        this.#clearHighlight()
        await this.pager.display(section, { block })
    }

    async goToAnchor(path, anchor) {
        const index = this.book.spineIndexOf(path)
        if (index < 0) return
        this.#dismissToast()
        this.#clearHighlight()
        await this.pager.display(index, { anchor })
    }

    next() {
        this.#dismissToast()
        this.#clearHighlight()
        return this.pager.next()
    }

    prev() {
        this.#dismissToast()
        this.#clearHighlight()
        return this.pager.prev()
    }

    // Physical directions map to reading order depending on the writing mode.
    goLeft() {
        return this.pager.vertical ? this.next() : this.prev()
    }

    goRight() {
        return this.pager.vertical ? this.prev() : this.next()
    }

    #bindNavigation() {
        const stage = $('#stage')

        document.addEventListener('keydown', e => {
            if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return
            const typing = e.target.closest?.('input, textarea, [contenteditable]')
            if (e.key === 'Escape') {
                if (this.closePanels()) return
                if (!this.#searchNavHidden) return this.#dismissSearchNav()
                return this.setChrome(false)
            }
            if (e.key === 'F3' && this.#searchHits.length && !this.panelOpen) {
                e.preventDefault()
                return this.#stepSearchHit(e.shiftKey ? -1 : 1)
            }
            if (typing || this.panelOpen) return
            switch (e.key) {
                case 'ArrowLeft': this.goLeft(); break
                case 'ArrowRight': this.goRight(); break
                case 'ArrowDown': case 'PageDown': this.next(); break
                case 'ArrowUp': case 'PageUp': this.prev(); break
                case ' ':
                    if (e.target.closest?.('button, a[href], summary, select, [role="button"], [role="tab"]')) return
                    e.shiftKey ? this.prev() : this.next()
                    break
                case 'Home': this.pager.display(this.pager.section, { page: 0 }); break
                case 'End': this.pager.display(this.pager.section, { page: 'last' }); break
                case 't': case 'T': this.openPanel('toc'); break
                case 'b': case 'B': this.toggleBookmark(); break
                case '/': this.openPanel('search'); break
                case 'n':
                    if (!this.#searchNavHidden) this.#stepSearchHit(1)
                    else return
                    break
                case 'N':
                    if (!this.#searchNavHidden) this.#stepSearchHit(-1)
                    else return
                    break
                default: return
            }
            e.preventDefault()
        })

        // Tap zones and swipes.
        let start = null
        stage.addEventListener('pointerdown', e => {
            // A tap that only dismisses the settings popover should not turn the page.
            if (!e.isPrimary || e.button > 0 || this.#closeSettings()) return start = null
            start = { x: e.clientX, y: e.clientY, t: performance.now() }
        })
        stage.addEventListener('pointercancel', () => start = null)
        stage.addEventListener('pointerup', e => {
            if (!start || !e.isPrimary) return
            const dx = e.clientX - start.x
            const dy = e.clientY - start.y
            const dt = performance.now() - start.t
            start = null
            if (e.target.closest('a[href], button')) return
            if (String(getSelection()).trim()) return

            if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800) {
                // Swipe: dragging the page towards the side it came from turns back.
                return dx > 0 ? this.goRight() : this.goLeft()
            }
            if (Math.hypot(dx, dy) > 10) return

            const rect = stage.getBoundingClientRect()
            const x = (e.clientX - rect.left) / rect.width
            if (x < .3 || x > .7) {
                this.setChrome(false)
                return x < .3 ? this.goLeft() : this.goRight()
            }
            this.setChrome(!this.chromeVisible)
        })

        // Wheel / trackpad: one page per gesture.
        let wheelLock = false, wheelIdle, wheelSum = 0
        stage.addEventListener('wheel', e => {
            e.preventDefault()
            clearTimeout(wheelIdle)
            wheelIdle = setTimeout(() => {
                wheelLock = false
                wheelSum = 0
            }, 180)
            if (wheelLock) return
            wheelSum += Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY
                : this.pager.vertical ? -e.deltaX : e.deltaX
            if (Math.abs(wheelSum) < 30) return
            wheelLock = true
            wheelSum > 0 ? this.next() : this.prev()
        }, { passive: false })

        $('#edge-left').addEventListener('click', () => this.goLeft())
        $('#edge-right').addEventListener('click', () => this.goRight())
        $('#cover-hint').addEventListener('click', () => this.next())
        $('#bookmark-button').addEventListener('click', () => this.toggleBookmark())

        // Links inside the book (e.g. its own table of contents).
        $('#content').addEventListener('click', e => {
            const a = e.target.closest('a[data-path]')
            if (!a) return
            e.preventDefault()
            this.goToPath(a.dataset.path, a.dataset.fragment)
        })

        let resizeTimer
        new ResizeObserver(() => {
            clearTimeout(resizeTimer)
            resizeTimer = setTimeout(() => this.pager.relayout(), 120)
        }).observe(stage)

        // Slider over the whole book.
        const slider = $('#slider')
        const preview = $('#slider-preview')
        slider.addEventListener('input', () => {
            const ratio = slider.value / 1000
            const { section } = this.#fractionToLocation(ratio)
            const title = this.book.spine[section].title || ''
            const percent = Math.round(ratio * 100)
            preview.hidden = false
            preview.textContent = section === 0 ? title : `${title} ・ ${percent}%`
            const pos = slider.dir === 'rtl' ? 1 - ratio : ratio
            preview.style.left = `calc(${pos * 100}% + ${(0.5 - pos) * 16}px)`
            this.#paintSlider()
        })
        slider.addEventListener('change', async () => {
            preview.hidden = true
            this.#clearHighlight()
            const { section, fraction } = this.#fractionToLocation(slider.value / 1000)
            await this.pager.display(section, { fraction })
        })
    }

    // ---- bookmarks ------------------------------------------------------

    #bookmarksOnCurrentPage() {
        if (!this.pager || this.pager.section < 0 || this.pager.isCover) return []
        const path = this.book.spine[this.pager.section]?.path
        if (!path) return []
        return bookmarks.filter(b => b.path === path && this.pager.pageOfAnchor(b.anchor) === this.pager.page)
    }

    toggleBookmark() {
        if (!this.pager || this.pager.section < 0 || this.pager.isCover) return
        const existing = this.#bookmarksOnCurrentPage()
        if (existing.length) {
            const ids = new Set(existing.map(b => b.id))
            bookmarks = bookmarks.filter(b => !ids.has(b.id))
            this.#renderBookmarks()
            this.#updateBookmarkState()
            persist()
            this.toast('しおりを外しました', 2200)
            return
        }
        if (bookmarks.length >= MAX_BOOKMARKS) {
            this.toast(`しおりは最大 ${MAX_BOOKMARKS} 件までです。不要なしおりを削除してから追加してください`, 3500)
            return
        }
        const section = this.pager.section
        const path = this.book.spine[section].path
        const anchor = this.pager.currentAnchor()
        const heading = this.pager.currentHeading()
        bookmarks.push({
            id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            path,
            anchor,
            chapter: this.book.spine[section].title ?? '',
            subheading: heading?.label ?? '',
            excerpt: this.pager.excerptAt(anchor),
            createdAt: Date.now(),
        })
        bookmarks.sort((a, b) => {
            const sa = this.book.spineIndexOf(a.path)
            const sb = this.book.spineIndexOf(b.path)
            if (sa !== sb) return sa - sb
            if (a.anchor.block !== b.anchor.block) return a.anchor.block - b.anchor.block
            return a.anchor.offset - b.anchor.offset
        })
        this.#renderBookmarks()
        this.#updateBookmarkState()
        persist()
        this.toast('しおりを挟みました', 2200)
    }

    #removeBookmark(id) {
        bookmarks = bookmarks.filter(b => b.id !== id)
        this.#renderBookmarks()
        this.#updateBookmarkState()
        persist()
    }

    #updateBookmarkState() {
        if (!this.pager || this.pager.section < 0) return
        const button = $('#bookmark-button')
        const ribbon = $('#bookmark-ribbon')
        const disabled = this.pager.isCover
        const active = !disabled && this.#bookmarksOnCurrentPage().length > 0
        button.disabled = disabled
        button.setAttribute('aria-pressed', String(active))
        button.setAttribute('aria-label', active ? 'しおりを外す' : 'しおりを挟む')
        button.title = active ? 'しおりを外す (B)' : 'しおりを挟む (B)'
        ribbon.hidden = !active

        const activeIds = new Set(active ? this.#bookmarksOnCurrentPage().map(b => b.id) : [])
        for (const el of document.querySelectorAll('#bookmarks-list .bookmark-jump'))
            el.setAttribute('aria-current', String(activeIds.has(el.dataset.id)))
    }

    #renderBookmarks() {
        const list = $('#bookmarks-list')
        const empty = $('#bookmarks-empty')
        const badge = $('#bookmarks-badge')
        list.replaceChildren()
        empty.hidden = bookmarks.length > 0
        badge.hidden = bookmarks.length === 0
        badge.textContent = String(bookmarks.length)

        const activeIds = new Set(this.pager?.section >= 0
            ? this.#bookmarksOnCurrentPage().map(b => b.id) : [])

        for (const bm of bookmarks) {
            const li = document.createElement('li')
            li.className = 'bookmark-item'

            const jump = document.createElement('button')
            jump.type = 'button'
            jump.className = 'bookmark-jump'
            jump.dataset.id = bm.id
            jump.setAttribute('aria-current', String(activeIds.has(bm.id)))

            const heading = document.createElement('span')
            heading.className = 'bookmark-heading'
            heading.textContent = bm.subheading ? `${bm.chapter} — ${bm.subheading}` : bm.chapter

            const excerpt = document.createElement('span')
            excerpt.className = 'bookmark-excerpt'
            excerpt.textContent = bm.excerpt || bm.chapter

            jump.append(heading, excerpt)
            jump.addEventListener('click', () => {
                this.closePanels()
                this.goToAnchor(bm.path, bm.anchor)
            })

            const remove = document.createElement('button')
            remove.type = 'button'
            remove.className = 'icon-button bookmark-remove'
            remove.setAttribute('aria-label', `${bm.chapter}のしおりを削除`)
            remove.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>'
            remove.addEventListener('click', () => this.#removeBookmark(bm.id))

            li.append(jump, remove)
            list.append(li)
        }
    }

    // ---- chrome & panels ------------------------------------------------

    toast(message, duration = 3000) {
        const el = $('#toast')
        el.textContent = message
        el.hidden = false
        document.body.classList.add('toast-visible')
        clearTimeout(this.toastTimer)
        this.toastTimer = setTimeout(() => this.#dismissToast(), duration)
    }

    #dismissToast() {
        clearTimeout(this.toastTimer)
        $('#toast').hidden = true
        document.body.classList.remove('toast-visible')
    }

    setChrome(visible) {
        if (visible) this.#dismissToast()
        this.chromeVisible = visible
        document.body.classList.toggle('chrome-visible', visible)
        if (!visible) this.#closeSettings()
    }

    get panelOpen() {
        return !$('#toc-panel').hidden || !$('#search-panel').hidden
    }

    #setTocTab(tab) {
        this.#tocTab = tab === 'bookmarks' ? 'bookmarks' : 'toc'
        const isToc = this.#tocTab === 'toc'
        $('#tab-toc').setAttribute('aria-selected', String(isToc))
        $('#tab-bookmarks').setAttribute('aria-selected', String(!isToc))
        $('#toc-view').hidden = !isToc
        $('#bookmarks-view').hidden = isToc
        if (!isToc) this.#updateBookmarkState()
    }

    openPanel(name) {
        this.#dismissToast()
        this.closePanels()
        this.#closeSettings()
        const panel = $(`#${name}-panel`)
        panel.hidden = false
        $('#scrim').hidden = false
        this.lastFocus = document.activeElement
        if (name === 'search') {
            if (!$('#search-input').value.trim())
                $('#search-status').textContent = '旧字体・異体字でも検索できます'
            const active = this.#searchButtons[this.#searchHitIndex]
            if (active) {
                active.scrollIntoView({ block: 'center' })
                active.focus({ preventScroll: true })
            } else {
                $('#search-input').focus()
                $('#search-input').select()
            }
        } else {
            const view = $(this.#tocTab === 'bookmarks' ? '#bookmarks-view' : '#toc-view')
            const current = Array.from(view.querySelectorAll('[aria-current="true"]'))
                .find(el => el.offsetParent !== null)
            current?.scrollIntoView({ block: 'center' })
            ;(current ?? panel.querySelector('[data-close]')).focus({ preventScroll: true })
        }
    }

    closePanels() {
        let closed = false
        for (const panel of document.querySelectorAll('.panel')) {
            if (!panel.hidden) closed = true
            panel.hidden = true
        }
        $('#scrim').hidden = true
        if (closed) this.lastFocus?.focus?.({ preventScroll: true })
        return closed || this.#closeSettings()
    }

    #closeSettings({ restoreFocus = false } = {}) {
        const open = !$('#settings-panel').hidden
        $('#settings-panel').hidden = true
        $('#settings-button').setAttribute('aria-expanded', 'false')
        if (open && restoreFocus) $('#settings-button').focus({ preventScroll: true })
        return open
    }

    #bindPanels() {
        $('#toc-button').addEventListener('click', () => this.openPanel('toc'))
        $('#search-button').addEventListener('click', () => this.openPanel('search'))
        $('#scrim').addEventListener('click', () => this.closePanels())
        for (const button of document.querySelectorAll('[data-close]'))
            button.addEventListener('click', () => this.closePanels())

        $('#tab-toc').addEventListener('click', () => this.#setTocTab('toc'))
        $('#tab-bookmarks').addEventListener('click', () => this.#setTocTab('bookmarks'))
        $('.panel-tabs').addEventListener('keydown', e => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
            e.preventDefault()
            const next = this.#tocTab === 'toc' ? 'bookmarks' : 'toc'
            this.#setTocTab(next)
            $(next === 'toc' ? '#tab-toc' : '#tab-bookmarks').focus()
        })

        // Keep keyboard focus inside an open panel.
        document.addEventListener('focusin', e => {
            const panel = document.querySelector('.panel:not([hidden])')
            if (panel && !panel.contains(e.target)) {
                const target = Array.from(panel.querySelectorAll('input, a[href], button'))
                    .find(el => el.offsetParent !== null)
                target?.focus()
            }
        })
    }

    // ---- settings -------------------------------------------------------

    applySettings({ relayout = true, save = true } = {}) {
        // Read the position before any style change alters the layout.
        const anchor = relayout && this.pager?.section >= 0 ? this.pager.currentAnchor() : null
        const root = document.documentElement
        root.dataset.theme = settings.theme
        root.dataset.font = settings.font
        root.dataset.ruby = settings.ruby
        root.dataset.writing = settings.writing
        root.style.setProperty('--font-size', `${settings.fontSize}px`)
        root.style.setProperty('--line-height', LINE_HEIGHTS[settings.lineHeight] ?? LINE_HEIGHTS.normal)

        for (const group of document.querySelectorAll('.segmented[data-setting]'))
            for (const button of group.querySelectorAll('button'))
                button.setAttribute('aria-pressed', String(button.dataset.value === settings[group.dataset.setting]))
        const i = FONT_SIZES.indexOf(settings.fontSize)
        $('#font-size-value').textContent = `${settings.fontSize}px`
        $('#font-smaller').disabled = i <= 0
        $('#font-larger').disabled = i >= FONT_SIZES.length - 1

        const vertical = settings.writing === 'vertical'
        $('#slider').dir = vertical ? 'rtl' : 'ltr'
        $('#edge-left').setAttribute('aria-label', vertical ? '次のページ' : '前のページ')
        $('#edge-left').title = vertical ? '次のページ' : '前のページ'
        $('#edge-right').setAttribute('aria-label', vertical ? '前のページ' : '次のページ')
        $('#edge-right').title = vertical ? '前のページ' : '次のページ'
        $('#cover-hint').textContent = vertical ? '← めくって読み始める' : 'めくって読み始める →'

        const dark = settings.theme === 'dark'
            || (settings.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)
        let meta = document.querySelector('meta[name="theme-color"]')
        if (!meta) {
            meta = document.createElement('meta')
            meta.name = 'theme-color'
            document.head.append(meta)
        }
        meta.content = dark ? '#17161a' : settings.theme === 'sepia' ? '#f2ead8' : '#faf8f3'

        if (relayout && this.pager) {
            this.pager.relayout({ vertical, anchor })
            this.#updateEdgeStates()
        }
        if (save) persist()
    }

    #bindSettings() {
        const panel = $('#settings-panel')
        const button = $('#settings-button')
        button.addEventListener('click', e => {
            e.stopPropagation()
            const open = panel.hidden
            panel.hidden = !open
            button.setAttribute('aria-expanded', String(open))
        })
        document.addEventListener('pointerdown', e => {
            if (!panel.hidden && !panel.contains(e.target) && !button.contains(e.target)
                && !$('#stage').contains(e.target))
                this.#closeSettings()
        }, true)
        panel.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                e.stopPropagation()
                this.#closeSettings({ restoreFocus: true })
            }
        })

        for (const group of document.querySelectorAll('.segmented[data-setting]')) {
            group.addEventListener('click', e => {
                const b = e.target.closest('button[data-value]')
                if (!b) return
                const key = group.dataset.setting
                const value = b.dataset.value
                userSettings[key] = value
                settings[key] = value
                this.applySettings()
            })
        }
        const step = delta => {
            const i = FONT_SIZES.indexOf(settings.fontSize)
            const current = i < 0 ? FONT_SIZES.findIndex(s => s >= settings.fontSize) : i
            const next = FONT_SIZES[Math.max(0, Math.min(FONT_SIZES.length - 1, current + delta))]
            userSettings.fontSize = next
            settings.fontSize = next
            this.applySettings()
        }
        $('#font-smaller').addEventListener('click', () => step(-1))
        $('#font-larger').addEventListener('click', () => step(1))

        matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.applySettings({ relayout: false, save: false }))
    }

    // ---- search ---------------------------------------------------------

    get #searchNavHidden() {
        return $('#search-nav').hidden
    }

    #bindSearch() {
        let timer
        $('#search-input').addEventListener('input', () => {
            clearTimeout(timer)
            timer = setTimeout(() => this.runSearch(), 200)
        })
        $('#search-form').addEventListener('submit', e => {
            e.preventDefault()
            clearTimeout(timer)
            this.runSearch()
            $('#search-results button')?.focus()
        })
        $('#search-prev').addEventListener('click', () => this.#stepSearchHit(-1))
        $('#search-next').addEventListener('click', () => this.#stepSearchHit(1))
        $('#search-nav-list').addEventListener('click', () => this.openPanel('search'))
        $('#search-nav-close').addEventListener('click', () => this.#dismissSearchNav())
    }

    runSearch() {
        const query = $('#search-input').value.trim()
        const status = $('#search-status')
        const list = $('#search-results')
        list.replaceChildren()
        this.#dismissSearchNav()
        this.#searchQuery = query
        this.#searchHits = []
        this.#searchTotal = 0
        this.#searchButtons = []

        if (!query) {
            status.textContent = '旧字体・異体字でも検索できます'
            return
        }
        if (!this.index) return status.textContent = '検索の準備をしています…'

        const { results, total } = this.index.search(query)
        this.#searchHits = results
        this.#searchTotal = total
        status.textContent = total
            ? `${total.toLocaleString('ja-JP')} 件見つかりました${total > results.length ? `（先頭 ${results.length} 件を表示）` : ''}`
            : '見つかりませんでした'

        let lastSection = -1
        results.forEach((hit, idx) => {
            if (hit.section !== lastSection) {
                lastSection = hit.section
                const group = document.createElement('li')
                group.className = 'result-group'
                group.textContent = this.book.spine[hit.section].title
                list.append(group)
            }
            const li = document.createElement('li')
            const button = document.createElement('button')
            const text = document.createElement('span')
            text.className = 'result-text'
            const mark = document.createElement('mark')
            mark.textContent = hit.match
            text.append(hit.before, mark, hit.after)
            button.append(text)
            button.addEventListener('click', () => this.#showHitByIndex(idx))
            li.append(button)
            list.append(li)
            this.#searchButtons.push(button)
        })
    }

    async #showHitByIndex(index) {
        const hits = this.#searchHits
        if (!hits.length) return
        const token = ++this.#searchNavToken
        const i = ((index % hits.length) + hits.length) % hits.length
        this.#searchHitIndex = i
        const hit = hits[i]

        this.closePanels()
        const ok = await this.pager.display(hit.section, { anchor: hit.start })
        if (!ok || token !== this.#searchNavToken || this.#searchHits !== hits || this.#searchHitIndex !== i) return

        this.#clearHighlight()
        if (globalThis.Highlight && CSS.highlights) {
            const others = []
            for (let k = 0; k < hits.length; k++) {
                if (k === i || hits[k].section !== hit.section) continue
                const r = this.pager.rangeFromAnchors(hits[k].start, hits[k].end)
                if (r) others.push(r)
            }
            if (others.length) CSS.highlights.set('search-hits', new Highlight(...others))
            const activeRange = this.pager.rangeFromAnchors(hit.start, hit.end)
            if (activeRange) CSS.highlights.set('search-hit', new Highlight(activeRange))
        }

        for (let k = 0; k < this.#searchButtons.length; k++)
            this.#searchButtons[k].setAttribute('aria-current', String(k === i))

        this.#renderSearchNav()
    }

    #stepSearchHit(delta) {
        if (!this.#searchHits.length) return
        const next = this.#searchHitIndex < 0
            ? (delta > 0 ? 0 : this.#searchHits.length - 1)
            : this.#searchHitIndex + delta
        this.#showHitByIndex(next)
    }

    #renderSearchNav() {
        const nav = $('#search-nav')
        const count = this.#searchHits.length
        if (!count || this.#searchHitIndex < 0) {
            nav.hidden = true
            document.body.classList.remove('search-nav-visible')
            return
        }
        $('#search-nav-query').textContent = this.#searchQuery
        const totalLabel = this.#searchTotal > count ? `${count}+` : String(count)
        $('#search-nav-count').textContent = `${this.#searchHitIndex + 1} / ${totalLabel}`
        $('#search-prev').disabled = count <= 1
        $('#search-next').disabled = count <= 1
        nav.hidden = false
        document.body.classList.add('search-nav-visible')
    }

    #dismissSearchNav() {
        this.#searchNavToken++
        this.#clearHighlight()
        this.#searchHitIndex = -1
        for (const b of this.#searchButtons) b.removeAttribute('aria-current')
        $('#search-nav').hidden = true
        document.body.classList.remove('search-nav-visible')
    }

    #clearHighlight() {
        CSS.highlights?.delete('search-hit')
        CSS.highlights?.delete('search-hits')
    }

    // ---- progress -------------------------------------------------------

    #fractionToLocation(fraction) {
        if (fraction <= 0) return { section: 0, fraction: 0 }
        const total = this.weights.reduce((a, b) => a + b, 0)
        if (!total) return { section: 0, fraction: 0 }
        let target = fraction * total
        for (let i = 0; i < this.weights.length; i++) {
            const w = this.weights[i]
            if (w <= 0) continue
            if (target <= w || i === this.weights.length - 1)
                return { section: i, fraction: Math.max(0, Math.min(1, target / w)) }
            target -= w
        }
        return { section: this.weights.length - 1, fraction: 1 }
    }

    #bookFraction() {
        const { section, page, pages } = this.pager
        if (section <= 0 && this.pager.isCover) return 0
        const total = this.weights.reduce((a, b) => a + b, 0)
        if (!total) return 0
        const before = this.weights.slice(0, section).reduce((a, b) => a + b, 0)
        const last = this.weights.length - 1
        const within = pages > 1 ? page / (pages - 1) : (section === last ? 1 : 0.5)
        return Math.max(0, Math.min(1, (before + this.weights[section] * within) / total))
    }

    #paintSlider() {
        const slider = $('#slider')
        slider.style.setProperty('--fill', `${slider.value / 10}%`)
        slider.style.setProperty('--fill-dir', slider.dir === 'rtl' ? 'to left' : 'to right')
    }

    #updateEdgeStates() {
        if (!this.pager) return
        const vertical = this.pager.vertical
        $('#edge-left').disabled = vertical ? this.pager.atEnd : this.pager.atStart
        $('#edge-right').disabled = vertical ? this.pager.atStart : this.pager.atEnd
    }

    #syncTocCurrent() {
        if (!this.pager || this.pager.section < 0) return
        const section = this.pager.section
        const path = this.book.spine[section].path
        const heading = this.pager.currentHeading()
        for (const a of document.querySelectorAll('#toc-list a[data-path]'))
            a.setAttribute('aria-current', String(a.dataset.path === path))
        for (const a of document.querySelectorAll('#toc-list .toc-sublist a')) {
            const match = heading && Number(a.dataset.section) === section && Number(a.dataset.block) === heading.block
            a.setAttribute('aria-current', String(Boolean(match)))
        }
    }

    #updateProgress() {
        const { section, page, pages } = this.pager
        const fraction = this.#bookFraction()
        const slider = $('#slider')
        if (document.activeElement !== slider || $('#slider-preview').hidden)
            slider.value = Math.round(fraction * 1000)
        this.#paintSlider()

        const title = this.book.spine[section].title ?? ''
        const heading = this.pager.currentHeading()
        const fullTitle = heading ? `${title}　—　${heading.label}` : title
        const percent = `${Math.round(fraction * 100)}%`

        $('#chapter-label').textContent = fullTitle
        $('#progress-label').textContent = `${page + 1} / ${pages} ページ ・ ${percent}`
        $('#running-head').textContent = this.pager.isCover ? '' : fullTitle
        $('#folio').textContent = this.pager.isCover ? '' : `${page + 1} / ${pages}`
        $('#cover-hint').hidden = !this.pager.isCover || this.pager.atEnd

        if (this.index) {
            const totalChars = this.index.lengths.reduce((a, b) => a + b, 0)
            const approxMan = (totalChars / 10000).toFixed(1)
            $('#card-meta').textContent = `約 ${approxMan} 万字 ・ 読了 ${percent}`
        }

        this.#updateEdgeStates()
        this.#updateBookmarkState()
    }

    #onRelocate({ section }) {
        this.#updateProgress()
        this.#syncTocCurrent()
        // Anchors need layout, so compute them after the frame is painted.
        requestAnimationFrame(() => {
            if (this.pager.section !== section) return
            position = { path: this.book.spine[section].path, anchor: this.pager.currentAnchor() }
            persist()
        })
    }
}

const app = new App()
globalThis.app = app

const boot = () => app.start().catch(e => loader.fail(e))
$('#loader-retry').addEventListener('click', () => location.reload())
boot()
