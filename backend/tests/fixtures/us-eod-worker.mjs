import personalEod from '../../us-eod-worker.mjs';
import mockWorker from '../../worker.mjs';

export default {fetch: mockWorker.fetch, scheduled: personalEod.scheduled};
