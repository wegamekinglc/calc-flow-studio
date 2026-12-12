import { Workflow, CodeXml } from 'lucide-react';
import { useRef, type KeyboardEvent } from 'react';

export type AuthoringLanguage = 'sql' | 'python';

interface AuthoringTabsProps {
  language: AuthoringLanguage;
  disabled: boolean;
  onChange: (language: AuthoringLanguage) => void;
}

const tabs = [
  { language: 'sql', label: '计算图 · SQL' },
  { language: 'python', label: 'Python' },
] as const;

export function AuthoringTabs({ language, disabled, onChange }: AuthoringTabsProps) {
  const buttons = useRef<Partial<Record<AuthoringLanguage, HTMLButtonElement>>>({});

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let next: AuthoringLanguage;
    if (event.key === 'Home') next = 'sql';
    else if (event.key === 'End') next = 'python';
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      next = language === 'sql' ? 'python' : 'sql';
    } else return;
    event.preventDefault();
    onChange(next);
    buttons.current[next]?.focus();
  };

  return (
    <div className="authoring-selector">
      <span className="sr-label" id="studio-authoring-label">
        编写方式
      </span>
      <div className="segments" role="tablist" aria-labelledby="studio-authoring-label" onKeyDown={onKeyDown}>
        {tabs.map(({ language: id, label }) => (
          <button
            key={id}
            ref={(button) => {
              if (button) buttons.current[id] = button;
            }}
            type="button"
            role="tab"
            id={`studio-authoring-${id}`}
            aria-controls={`studio-authoring-panel-${id}`}
            aria-selected={language === id}
            tabIndex={language === id ? 0 : -1}
            className={language === id ? 'on' : ''}
            disabled={disabled}
            onClick={() => onChange(id)}
          >
            {id === 'sql' ? <Workflow /> : <CodeXml />}
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
