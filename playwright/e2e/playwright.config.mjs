import {defineConfig} from '@playwright/test'

export default defineConfig({
  retries: 1,
  reporter: [['list'], ...(process.env.PLAYWRIGHT_STREAM_REPORTER ? [[process.env.PLAYWRIGHT_STREAM_REPORTER]] : [])],
  use: {trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'only-on-failure'},
  projects: [{name: 'chromium', use: {browserName: 'chromium'}}]
})
