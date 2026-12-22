export default function Devices() {
  return <svg className="devices" aria-hidden="true" viewBox="0 0 390 240" fill="none">
    <defs>
      <linearGradient id="edge" x2=".82" y2="1">
        <stop stopColor="#d4fff6"/><stop offset=".31" stopColor="#7fd3cb"/><stop offset=".61" stopColor="#1b746c"/><stop offset="1" stopColor="#79f3ca"/>
      </linearGradient>
      <linearGradient id="side"><stop stopColor="#488381"/><stop offset=".16" stopColor="#234341"/><stop offset=".64" stopColor="#0e2929"/><stop offset=".7" stopColor="#42726b"/><stop offset="1" stopColor="#0c2929"/></linearGradient>
      <linearGradient id="base" x2="1" y2="1"><stop stopColor="#1b3636"/><stop offset=".45" stopColor="#335454"/><stop offset="1" stopColor="#0d2424"/></linearGradient>
      <linearGradient id="glass" x2=".85" y2=".95"><stop stopColor="#235755"/><stop offset=".35" stopColor="#103331"/><stop offset=".7" stopColor="#0c1e23"/><stop offset="1" stopColor="#124b42"/></linearGradient>
      <linearGradient id="shine" x2="1" y2="1"><stop stopColor="#99fff7" stopOpacity=".21"/><stop offset="1" stopColor="#4bcab7" stopOpacity="0"/></linearGradient>
      <filter id="blur" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="8"/></filter>
      <g id="arrows" strokeLinecap="round" strokeLinejoin="round" strokeWidth="5">
        <path d="M-19-8H17L8-17" stroke="#5fffc3"/>
        <path d="M19 8H-17L-8 17" stroke="#4de7ec"/>
      </g>
      <path id="star" d="M0-7Q.5-.5 6 0Q.5.5 0 7Q-.5.5-6 0Q-.5-.5 0-7" fill="#84ffe3"/>
    </defs>

    <g stroke="#49f4c3">
      <path d="M213 85Q280 -23 311 86" strokeDasharray="4 6" strokeWidth="1.7" strokeLinecap="round"/>
      <path d="M185 169Q212 219 293 166" strokeDasharray="4 6" strokeWidth="1.7" strokeLinecap="round"/>
    </g>
    <g fill="#52ffd3">
      <circle cx="275" cy="36" r="8" filter="url(#blur)"/><circle cx="275" cy="36" r="2.8"/>
      <circle cx="247" cy="188" r="9" filter="url(#blur)"/><circle cx="247" cy="188" r="2.8"/>
      <circle cx="57" cy="111" r="1.6"/><circle cx="359" cy="48" r="1.5"/>
    </g>
    <use href="#star" x="54" y="67"/><use href="#star" x="366" y="141"/><use href="#star" x="206" y="29"/>
    <use href="#star" transform="translate(96 207) scale(.72)"/>
    <use href="#star" transform="translate(263 121) scale(.66)"/>

    <path d="m19 173 140 53 85-52-142-44Z" fill="#010708" filter="url(#blur)"/>
    <path d="m21 159 207 4v6l-62 47q-4 3-12 1L24 171q-4-2-3-12" fill="url(#side)" stroke="#579d93"/>
    <path d="m48 175 42 15" stroke="#9abbaf" strokeWidth="2"/>
    <g transform="matrix(1 .35 -1 .69 83 117)">
      <rect width="146" height="64" rx="4" fill="url(#base)" stroke="url(#edge)" strokeWidth="1.4"/>
      <g stroke="#4a7370" strokeWidth=".55" fill="#071416">
        {Array.from({ length: 5 }, (_, row) =>
          Array.from({ length: 13 }, (_, key) => <rect key={row*13+key} x={10+key*9.8} y={6+row*6.9} width="8.6" height="5.8" rx="1"/>))}
        <rect x="51" y="33.6" width="42" height="5.8" rx="1"/>
      </g>
      <rect x="52" y="43" width="42" height="17" rx="2.4" fill="#193131" stroke="#58827e" strokeWidth=".7"/>
    </g>

    <g transform="matrix(1 .35 -.16 1 98 16)">
      <rect x="3" y="-1" width="146" height="103" rx="8" fill="url(#side)" stroke="#5faba3"/>
      <rect width="146" height="103" rx="7" stroke="url(#edge)" strokeWidth="1.6" fill="#071417"/>
      <rect x="6" y="6" width="134" height="89" rx="3" fill="url(#glass)" stroke="#366964"/>
      <path d="M7 7H99L49 94H7Z" fill="url(#shine)"/>
      <circle cx="73" cy="3" r="1" fill="#488c85"/>
      <circle cx="73" cy="51" r="26" fill="#19d49c" opacity=".2" filter="url(#blur)"/>
      <use href="#arrows" transform="translate(73 51)"/>
    </g>

    <ellipse cx="307" cy="200" rx="46" ry="10" fill="#040a0c" filter="url(#blur)"/>
    <g transform="matrix(1 -.36 .1 1 274 90)">
      <rect x="-5" y="-3" width="68" height="125" rx="12" fill="url(#side)" stroke="url(#edge)" strokeWidth="1.4"/>
      <rect width="68" height="125" rx="11" fill="#061315" stroke="url(#edge)" strokeWidth="1.6"/>
      <rect x="4.5" y="4.5" width="59" height="116" rx="8" fill="url(#glass)" stroke="#33635e"/>
      <path d="M5 76V14Q5 5 14 5H58Z" fill="url(#shine)"/>
      <path d="M26 11H42" stroke="#061313" strokeWidth="5" strokeLinecap="round"/>
      <path d="M23 116H45" stroke="#86b8af" strokeWidth="2" strokeLinecap="round"/>
      <path d="M-5 34v11m0 5v11" stroke="#7bb2a8" strokeWidth="2" strokeLinecap="round"/>
      <circle cx="34" cy="62" r="19" fill="#25efbc" opacity=".18" filter="url(#blur)"/>
      <use href="#arrows" transform="translate(34 62) scale(.71)"/>
    </g>
  </svg>
}
