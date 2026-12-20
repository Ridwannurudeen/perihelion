import { ROLES, ROLE_META, type Role } from "../lib/roles";

export function RoleStrip({
  activeRole,
  onChange,
  showConsoleJump = true,
}: {
  activeRole: Role;
  onChange: (role: Role) => void;
  showConsoleJump?: boolean;
}) {
  return (
    <nav className="role-strip" id="role-switcher" aria-label="Demo role switcher">
      {ROLES.map((role) => {
        const meta = ROLE_META[role];
        const active = role === activeRole;
        return (
          <button
            key={role}
            type="button"
            className={`role-tab ${active ? "active" : ""}`}
            onClick={() => onChange(role)}
            aria-pressed={active}
          >
            <span className="role-step">{meta.step}</span>
            <span className="role-copy">
              <span className="role-name">{meta.label}</span>
              <span className="role-verb">{meta.verb}</span>
            </span>
          </button>
        );
      })}
      {showConsoleJump ? (
        <a className="console-jump" href="#role-console">
          Go to {ROLE_META[activeRole].label} console
        </a>
      ) : null}
    </nav>
  );
}
