import _ from "underscore";
import Backbone from "backbone";
import Marionette from "marionette";
import Radio from "backbone.radio";

import SearchNotationResultCollection from "collections/SearchNotationResultCollection";
import IncrementalClientSideLoader from "utils/IncrementalClientSideLoader";

import SearchResultHeadingView from "../SearchResultHeadingView";
import NeumeGalleryView from "./NeumeGalleryView";
import ContourChoiceView from "./ContourChoiceView";
import IntervalChoiceView from "./IntervalChoiceView";
import InputView from "./InputView";
import ResultView from "./ResultView";

var manuscriptChannel = Radio.channel('manuscript');

/**
 * Provide support for searching OMR data via the search interface. Required
 * initialization parameters:
 *
 *  - `manuscript`: the manuscript model to initialize with
 *
 * See SearchView for a further description of the contract this class fulfills.
 */
export default Marionette.Object.extend({
    description: 'OMR Search',

    results: null,
    manuscript: undefined,

    /**
     * Give a list of fields supported given the available search plugins
     */
    searchPlugins: [
        {
            name: 'neume-search',
            unavailableReason: 'Neume search is not available for this manuscript',
            fields: [
                {
                    name: 'Neume',
                    type: 'neume_names',
                    placeholder: 'e.g. punctum clivis'
                }
            ]
        },
        {
            name: 'pitch-search',
            unavailableReason: 'Pitch search is not available for this manuscript',
            fields: [
                {
                    name: 'Pitch',
                    type: 'pitch_names',
                    placeholder: 'e.g. c d e',
                    variant: {
                        label: 'Include transpositions',
                        tooltip: 'Also finds the pattern on other notes (c d e → d e f, e f g, …).\n' +
                            'Half steps may fall in different places.',
                        type: 'pitch_names_transposed'
                    }
                },
                {
                    name: 'Contour',
                    type: 'contour',
                    placeholder: 'e.g. u d r'
                },
                {
                    name: 'Interval',
                    type: 'intervals',
                    placeholder: 'e.g. u2 d3 r'
                }
            ]
        }
    ],

    initialize: function(options)
    {
        _.bindAll(this, 'resultFetchCallback', 'zoomToResult', 'getSearchMetadata');

        var manuscriptModel = options.manuscript;

        this.manuscript = manuscriptModel.get('id');
        this.neumeExemplars = new Backbone.Collection(manuscriptModel.get('neume_exemplars'));

        this.fields = [];

        // List every field, disabling those whose plugin is not activated
        _.forEach(this.searchPlugins, function (plugin)
        {
            var activated = manuscriptModel.isPluginActivated(plugin.name);

            _.forEach(plugin.fields, function (field)
            {
                this.fields.push(activated ? field : _.extend({}, field, {
                    disabled: true,
                    disabledReason: plugin.unavailableReason
                }));
            }, this);
        }, this);

        this.results = new SearchNotationResultCollection();
        this.displayedResults = new SearchNotationResultCollection();
        this.resultLoadingHandler = new IncrementalClientSideLoader(this.displayedResults, this.results);

        this.listenTo(this.results, "sync", this.resultFetchCallback);
        this.listenTo(manuscriptChannel, 'highlight:selected', this.selectResultAt);
    },

    onSearch: function (query)
    {
        this.query = query;

        this.abortPendingSearch();
        this.clearDivaBoxes();

        // Handle the empty case
        if (!this.query)
        {
            this.results.reset(null);
        }
        else
        {
            this.results.updateParameters({
                field: this.field.type,
                fieldName: this.field.name,
                query: this.query,
                manuscript: this.manuscript
            });

            this.pendingSearch = this.resultLoadingHandler.fetch();
        }
        return false;
    },

    /** Drop the search in flight, so its late response can't replace newer results. */
    abortPendingSearch: function ()
    {
        if (this.pendingSearch)
            this.pendingSearch.abort();
    },

    getDivaAdapter: function ()
    {
        return manuscriptChannel.request('diva');
    },

    resultFetchCallback: function()
    {
        var divaAdapter = this.getDivaAdapter();
        if (!divaAdapter)
            return;

        divaAdapter.setHighlights(this.results.pluck('boxes'));

        if (this.results.length > 0)
            this.zoomToResult(this.results.at(0));
    },

    /** Stop displaying Diva highlights */
    clearDivaBoxes: function ()
    {
        var divaAdapter = this.getDivaAdapter();
        // If we pass an empty array, then all highlights are erased.
        if (divaAdapter)
            divaAdapter.setHighlights([]);
    },

    /** Mark the result whose box was clicked in the viewer; its row may not be loaded yet. */
    selectResultAt: function (selection)
    {
        // The clicked box belongs to another field's search when OMR's list is
        // gone or was never shown.
        if (!this.resultView || this.resultView.isDestroyed())
            return;

        while (this.displayedResults.length <= selection.resultIndex && this.resultLoadingHandler.hasMore())
            this.resultLoadingHandler.continueLoading();

        this.resultView.setSelectedResult(this.displayedResults.at(selection.resultIndex) || null);
    },

    zoomToResult: function(model)
    {
        var divaAdapter = this.getDivaAdapter();
        if (!divaAdapter)
            return;

        this.resultView.setSelectedResult(model);

        divaAdapter.focusResult(this.results.indexOf(model));
    },

    serializeData: function()
    {
        return {
            searchFields: this.fields
        };
    },

    getSearchMetadata: function ()
    {
        var numFound = this.results.numFound || 0;
        return {
            fieldName: this.field.name,
            query: this.query,
            displayedQuery: this.query,
            numFound: numFound,
            shownCount: this.results.length
        };
    },

    display: function(field, query, regions)
    {
        this.field = field;
        this.query = query;
        this.results.reset();

        // Input
        var inputView = new InputView({initialQuery: this.query, placeholder: field.placeholder});
        regions.searchInput.show(inputView);

        // Neume gallery
        if (field.type === 'neume_names' && this.neumeExemplars.length > 0)
        {
            var gallery = new NeumeGalleryView({
                collection: this.neumeExemplars
            });

            inputView.listenTo(gallery, 'use:neume', function(newQuery)
            {
                inputView.insertSearchString(newQuery, true);
            });
            regions.searchHelper.show(gallery);
        }
        else if (field.type === 'contour')
        {
            var contourChoices = new ContourChoiceView();
            inputView.listenTo(contourChoices, 'use:contour', function(newQuery)
            {
                inputView.insertSearchString(newQuery, true);
            });
            regions.searchHelper.show(contourChoices);
        }
        else if (field.type === 'intervals'){
            var intervalChoices = new IntervalChoiceView();
            inputView.listenTo(intervalChoices, 'use:interval', function(newQuery)
            {
                inputView.insertSearchString(newQuery, true);
            });
            regions.searchHelper.show(intervalChoices);
        }
        else
        {
            regions.searchHelper.empty();
        }

        // Result heading
        regions.searchResultHeading.show(new SearchResultHeadingView({
            collection: this.results,
            showLoading: true,
            getSearchMetadata: this.getSearchMetadata
        }));

        // Results
        var resultView = new ResultView({
            collection: this.displayedResults
        });

        this.resultView = resultView;

        this.listenTo(resultView, 'continue:loading', this._continueLoadingResults);
        this.listenTo(resultView, 'zoomToResult', this.zoomToResult);

        // Clear results from Diva when the results are no longer displayed
        this.listenTo(resultView, 'destroy', this.abortPendingSearch);
        this.listenTo(resultView, 'destroy', this.clearDivaBoxes);

        regions.searchResults.show(resultView);

        // Trigger initial search
        if (this.query)
            this.triggerMethod('search', query);
    },

    /**
     * Display more search results if they are available
     *
     * @private
     */
    _continueLoadingResults: function ()
    {
        this.resultLoadingHandler.continueLoading();
    },

    onDestroy: function ()
    {
        this.stopListening();
    }
});
