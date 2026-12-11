import Marionette from 'marionette';
import $ from 'jquery';

import template from './interval-choice-list.template.html';

export default Marionette.CollectionView.extend({
    template,

    events: {
        'click [data-search-value]': 'onChoiceClicked'
    },

    onChoiceClicked: function (event) {
        event.preventDefault();
        // currentTarget, because a click on a label's <sup> targets the <sup>
        this.trigger('use:interval', $(event.currentTarget).attr('data-search-value'));
    }
});