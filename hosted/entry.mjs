import {releaseConfig} from '../release-config/bootstrap.mjs'
import {createHostedRegister} from '../src/server/hosted-register.mjs'

export default createHostedRegister(releaseConfig)
