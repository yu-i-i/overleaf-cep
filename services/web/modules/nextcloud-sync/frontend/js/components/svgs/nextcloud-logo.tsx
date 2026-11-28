function NextcloudLogo({ size = 40 }: { size?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      aria-label="Nextcloud"
      role="img"
      viewBox="0 0 512 512"
      width={size}
      height={size}
    >
      <rect width="512" height="512" rx="15%" fill="#ffffff" />
      <g stroke="#0082c9" strokeWidth="43" fill="none">
        <circle r="52" cy="256" cx="79" />
        <circle r="92" cy="256" cx="256" />
        <circle r="52" cy="256" cx="433" />
      </g>
    </svg>
  )
}

export default NextcloudLogo
