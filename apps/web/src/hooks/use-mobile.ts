import * as React from "react"

const MOBILE_BREAKPOINT = 768

// shadcn's use-mobile, with the initial value read during the first render (client-only SPA) instead of set in the
// effect, so phones never render the desktop layout first and the effect only subscribes.
export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState(() => window.innerWidth < MOBILE_BREAKPOINT)

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    }
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return isMobile
}
