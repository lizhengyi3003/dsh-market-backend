import {createApp} from './app.js';
import {config} from './config.js';

const {app} = await createApp();
await app.listen(config.PORT, '0.0.0.0');
