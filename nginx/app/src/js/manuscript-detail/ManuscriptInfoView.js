import Marionette from 'marionette';

import template from './manuscript-info.template.html';

export default Marionette.View.extend({
    template,

    modelEvents: {
        change: 'render'
    }
});
