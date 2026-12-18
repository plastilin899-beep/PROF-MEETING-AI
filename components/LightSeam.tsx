export function LightSeam() {
  return (
    <svg
      className="light-seam"
      viewBox="0 0 760 240"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id="seam-blue" x1="60" y1="190" x2="720" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#0297DE" stopOpacity="0" />
          <stop offset=".35" stopColor="#0AA2EB" />
          <stop offset=".78" stopColor="#8ED7FF" />
          <stop offset="1" stopColor="#F3F7FC" />
        </linearGradient>
        <linearGradient id="seam-coral" x1="520" y1="40" x2="760" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FC734D" stopOpacity="0" />
          <stop offset=".55" stopColor="#FC734D" />
          <stop offset="1" stopColor="#FFB29E" />
        </linearGradient>
        <filter id="seam-blur" x="-20%" y="-60%" width="140%" height="220%">
          <feGaussianBlur stdDeviation="12" />
        </filter>
      </defs>
      <path
        d="M40 214C206 188 334 112 474 66c92-31 180-42 286-32"
        stroke="url(#seam-blue)"
        strokeWidth="22"
        strokeLinecap="round"
        opacity=".22"
        filter="url(#seam-blur)"
      />
      <path
        d="M40 214C206 188 334 112 474 66c92-31 180-42 286-32"
        stroke="url(#seam-blue)"
        strokeWidth="1.5"
        strokeLinecap="round"
        opacity=".9"
      />
      <path
        d="M462 92c88-36 172-58 298-62"
        stroke="url(#seam-coral)"
        strokeWidth="16"
        strokeLinecap="round"
        opacity=".26"
        filter="url(#seam-blur)"
      />
      <path
        d="M500 78c84-27 162-42 260-46"
        stroke="url(#seam-coral)"
        strokeWidth="1.4"
        strokeLinecap="round"
        opacity=".9"
      />
      <circle cx="474" cy="66" r="3.2" fill="#F3F7FC" />
      <circle cx="474" cy="66" r="10" fill="#8ED7FF" opacity=".2" filter="url(#seam-blur)" />
    </svg>
  );
}
