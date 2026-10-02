import { Audio, Display, WiFi, mount } from '@geastack/core'
import App from './components/App.tsx'
import carousel from './stores/CarouselStore.ts'

Audio.setVolume(100)
Display.setBrightness(100)
Display.setFrameRate(20)
WiFi.setEnabled(true)

mount(App)
setInterval(() => carousel.tick(), 50)
