export function ReaderOrbit() {
  return (
    <svg className="reader-orbit" viewBox="0 0 360 220" aria-hidden="true">
      <g transform="translate(180 110) rotate(-23)">
        <circle r="61" fill="#ed491c" />
        {[36, 52, 68, 84].map((ry) => (
          <ellipse
            className="rail"
            pathLength="1"
            key={ry}
            rx="179"
            ry={ry}
            stroke="#958c7c"
            fill="none"
          />
        ))}
        <path
          d="M-59 34 Q0 38 59 34 M-59 49 Q0 55 59 49"
          stroke="#fff4dd"
          fill="none"
        />
        <circle r="16" cx="118" cy="51" fill="#201e1b" />
        <circle r="6" cx="-135" cy="-55" fill="#be3516" />
      </g>
    </svg>
  );
}
