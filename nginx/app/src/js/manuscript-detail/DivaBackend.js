import extractImageAttribution from './manifestMetadata';

/**
 * Load OpenSeadragon and expose it as the window.OpenSeadragon global that
 * Diva's bundle reads before it runs. OSD is vendored locally
 * (dependencies/openseadragon/) and pulled in as its own lazy chunk; the global
 * check short-circuits once it has loaded. Cantus uses version 6.1.1, because
 * it loads IIIF images whose info.json has an empty `sizes` array.
 */
function loadOpenSeadragon() {
    if (window.OpenSeadragon)
        return Promise.resolve();

    return import(/* webpackChunkName: "openseadragon" */ 'openseadragon')
        .then(module => {
            // The vendored UMD build assigns the OpenSeadragon function to
            // module.exports; expose it under the global Diva reads.
            window.OpenSeadragon = module.default || module;
        });
}

// OMR result focus: Diva's zoomToRegion padding is a fraction of the region, so
// one value can't frame both small and large boxes. Instead frame each result to
// span at least this fraction of the page, so results of any size zoom alike.
const OMR_MIN_VIEW_FRACTION = 0.4;
// Padding kept around a region already larger than that minimum span.
const OMR_MIN_ZOOM_PADDING = 2;

// omr-highlight-<generation>-<result>-<box>. The generation changes with each
// highlight set because Diva never clears its selected id.
const OMR_HIGHLIGHT_ID_PATTERN = /^omr-highlight-\d+-(\d+)-\d+$/;

/**
 * Diva backend for DivaAdapter. Lazily loads OpenSeadragon and the vendored Diva
 * bundle, mounts the viewer, and adapts Diva's public API to the adapter's
 * events, tracking the current page index and page URIs along the way.
 */
export default class DivaBackend {
    constructor(options) {
        this.rootElementId = options.rootElementId;
        this.manifestUrl = options.manifestUrl;

        this.instance = null;
        this.destroyed = false;

        // Adapter event subscribers. DivaView subscribes synchronously right
        // after initialize(), before the viewer exists, so on() only records
        // callbacks here; they fire once the underlying viewer events arrive.
        this.subscribers = {
            'viewer:loaded': [],
            'page:changed': [],
            'manifest:loaded': [],
            'highlight:selected': []
        };

        // Current page index, tracked from Diva's pagechange event.
        this.currentIndex = 0;

        // Page image URIs in Diva's page order, filled once the viewer is ready.
        this.pageURIs = [];

        // Canvas ids in the same order; Diva keys annotations by canvas.
        this.pageCanvasIds = [];

        this.pendingHighlights = null;
        this.pendingFocusIndex = null;
        // Each result's first drawn box: { id, pageIndex, region }.
        this.highlightsByResult = new Map();
        this.highlightGeneration = 0;

        // True once Diva's `ready` promise has resolved; page state must not be
        // read nor viewer commands issued before then.
        this.ready = false;

        this.onPageChange = this.handlePageChange.bind(this);
        this.onAnnotationSelect = this.handleAnnotationSelect.bind(this);
    }

    initialize() {
        // Diva exposes no manifest attribution, so fetch the manifest ourselves;
        // kept off initialize()'s promise so a failed fetch can't reject it.
        this.loadManifestMetadata();

        // Each step is gated on `destroyed` so navigating away mid-load does not
        // construct a viewer against a DOM node that no longer exists.
        return loadOpenSeadragon()
            .then(() => {
                if (this.destroyed)
                    return undefined;
                return import(/* webpackChunkName: "diva" */ 'diva');
            })
            .then(() => {
                if (this.destroyed)
                    return undefined;
                const Diva = window.Diva;
                if (!Diva)
                    throw new Error('Diva bundle loaded but window.Diva is undefined');

                // No acceptHeaders: /manifest-proxy/ uses DRF's JSONRenderer,
                // which 406s anything other than application/json.
                // showTitle: false — Cantus shows the title in its own header.
                // showSidebar: false — start with the sidebar collapsed; the
                // reader opens it from the toolbar.
                this.instance = new Diva(this.rootElementId, {
                    objectData: '/manifest-proxy/' + this.manifestUrl,
                    showTitle: false,
                    showSidebar: false
                });

                this.instance.addEventListener('pagechange', this.onPageChange);
                this.instance.addEventListener('annotationselect', this.onAnnotationSelect);

                // Cantus's folio label and chants panel track one folio at a
                // time, so open single-page.
                return this.instance.ready
                    .then(() => this.instance.setLayoutMode('single'))
                    .then(() => this.handleViewerReady());
            });
    }

    /**
     * Fetch the IIIF manifest and emit 'manifest:loaded' with the flattened
     * attribution metadata. Runs independently of initialize()'s load chain.
     */
    loadManifestMetadata() {
        fetch('/manifest-proxy/' + this.manifestUrl)
            .then(response => response.json())
            .then(manifest => {
                if (!this.destroyed)
                    this.emit('manifest:loaded', extractImageAttribution(manifest));
            })
            .catch(error => {
                console.error('Failed to load the IIIF manifest metadata', error); // eslint-disable-line no-console
            });
    }

    /**
     * Record a callback for an adapter event; see the constructor note on why
     * dispatch is deferred. 'page:changed' passes { index, imageURI };
     * 'manifest:loaded' passes the attribution metadata; 'viewer:loaded' passes
     * no argument.
     */
    on(event, callback) {
        if (this.subscribers[event])
            this.subscribers[event].push(callback);
    }

    handleViewerReady() {
        if (this.destroyed)
            return;

        var pages = this.instance.getPages();

        // Strip "/info.json" so each URI matches Folio.image_uri in Django/Solr.
        this.pageURIs = pages.map(
            page => page.primaryImage.id.replace(/\/info\.json$/, ''));
        this.pageCanvasIds = pages.map(page => page.canvasId);
        this.currentIndex = this.instance.getState().currentPageIndex || 0;
        this.ready = true;

        // Before the deferred focus below, which frames one of these boxes.
        if (this.pendingHighlights) {
            this.applyHighlights(this.pendingHighlights);
            this.pendingHighlights = null;
        }

        this.emit('viewer:loaded');

        if (this.pendingFocusIndex !== null) {
            this.focusResult(this.pendingFocusIndex);
            this.pendingFocusIndex = null;
        }

        this.emitPageChanged();
    }

    handlePageChange(event) {
        this.currentIndex = event.detail.pageIndex;

        if (this.ready)
            this.emitPageChanged();
    }

    // Diva also fires this for focusResult()'s selection, re-reporting the result.
    handleAnnotationSelect(event) {
        var match = OMR_HIGHLIGHT_ID_PATTERN.exec(event.detail.annotationId);
        if (match)
            this.emit('highlight:selected', { resultIndex: Number(match[1]) });
    }

    emitPageChanged() {
        this.emit('page:changed', {
            index: this.currentIndex,
            imageURI: this.getCurrentPageURI()
        });
    }

    emit(event, payload) {
        this.subscribers[event].forEach(callback => callback(payload));
    }

    getCurrentPageURI() {
        return this.pageURIs[this.currentIndex] || null;
    }

    getAllPageURIs() {
        return this.pageURIs.slice();
    }

    getCurrentPageIndex() {
        return this.currentIndex;
    }

    /** Go to the page with the given image URI, if the viewer has it. */
    gotoPageByURI(uri) {
        var index = this.pageURIs.indexOf(uri);
        if (index >= 0)
            this.instance.goToPage(index);
    }

    // next()/previous() follow the current layout, advancing a full opening in
    // a spread layout (both pages of an opening share one scroll position).
    goToNextPage() {
        this.instance.next();
    }

    goToPreviousPage() {
        this.instance.previous();
    }

    /**
     * Replace the drawn OMR boxes with one array of Solr boxes ({ p: imageURI,
     * x, y, w, h } in full-resolution pixels) per result. [] clears them.
     */
    setHighlights(resultRegions) {
        if (this.ready) {
            this.applyHighlights(resultRegions);
        } else {
            this.pendingHighlights = resultRegions;
            // A deferred focus indexes the previous results.
            this.pendingFocusIndex = null;
        }
    }

    /** Requires the page tables, so only call this once the viewer is ready. */
    applyHighlights(resultRegions) {
        var annotations = [];

        this.highlightGeneration += 1;
        this.highlightsByResult.clear();

        resultRegions.forEach((regions, resultIndex) => {
            regions.forEach((region, boxIndex) => {
                // Diva rejects the whole batch over one box off the manifest or
                // one invalid rectangle. Folios with no image have an empty URI.
                // Diva can't zoom to negative coordinates either; some OMR
                // boxes start at -1 and span most of the page.
                var pageIndex = this.pageURIs.indexOf(region.p);
                var xywh = [region.x, region.y, region.w, region.h];
                if (pageIndex < 0 || !xywh.every(Number.isFinite) || region.x < 0 || region.y < 0
                    || region.w <= 0 || region.h <= 0)
                    return;

                var id = ['omr-highlight', this.highlightGeneration, resultIndex, boxIndex].join('-');
                if (!this.highlightsByResult.has(resultIndex)) {
                    this.highlightsByResult.set(resultIndex, {
                        id: id,
                        pageIndex: pageIndex,
                        region: { x: region.x, y: region.y, width: region.w, height: region.h }
                    });
                }

                annotations.push({
                    id: id,
                    // No body, so Diva shows no hover tooltip.
                    target: this.pageCanvasIds[pageIndex] + '#xywh=' + xywh.join(',')
                });
            });
        });

        this.instance.setAnnotations(annotations);
    }

    /**
     * Go to the page of the OMR result at `resultIndex`, zoom to its first
     * drawn box, and select it. Diva selects one annotation at a time, so a
     * multi-system result marks only that box. A result with no drawn box
     * leaves the viewer where it is.
     */
    focusResult(resultIndex) {
        // A search can run before the viewer is ready; handleViewerReady
        // focuses the latest such request once the boxes are drawn.
        if (!this.ready) {
            this.pendingFocusIndex = resultIndex;
            return;
        }

        var highlight = this.highlightsByResult.get(resultIndex);
        if (!highlight)
            return;

        var page = this.instance.getPages()[highlight.pageIndex];
        var region = highlight.region;
        // pageSpan is 0 when the manifest omits page dimensions; the max() below
        // then falls back to OMR_MIN_ZOOM_PADDING.
        var pageSpan = Math.max(page.width || 0, page.height || 0);
        var boxSpan = Math.max(region.width, region.height);
        var padding = Math.max(
            OMR_MIN_ZOOM_PADDING,
            (pageSpan * OMR_MIN_VIEW_FRACTION / boxSpan - 1) / 2
        );

        this.instance.zoomToRegion(highlight.pageIndex, region, { padding: padding });
        this.instance.selectAnnotation(highlight.id);
    }

    destroy() {
        // Mark destroyed so an in-flight initialize() bails before constructing.
        this.destroyed = true;

        if (this.instance) {
            this.instance.removeEventListener('pagechange', this.onPageChange);
            this.instance.removeEventListener('annotationselect', this.onAnnotationSelect);
            this.instance.destroy();
        }

        this.instance = null;
    }
}
