import { useState } from 'react';
import { Icon } from '../ui';

/** Tags as words with a cross, and a small field to add one. */
export function TagField({ tags, onChange, disabled }: { tags: string[]; onChange: (t: string[]) => void; disabled?: boolean }) {
  const [text, setText] = useState('');
  const add = () => {
    const t = text.trim().replace(/^#/, '');
    setText('');
    if (t && !tags.some((x) => x.toLowerCase() === t.toLowerCase())) onChange([...tags, t]);
  };
  return (
    <div className="mx-tags">
      {tags.map((t) => <span key={t} title={t}><b>{t}</b><button type="button" aria-label={`Remove the tag ${t}`} disabled={disabled} onClick={() => onChange(tags.filter((x) => x !== t))}><Icon n="x" /></button></span>)}
      <input type="text" value={text} placeholder={tags.length ? 'Tag' : 'Add a tag'} aria-label="Add a tag" maxLength={40} disabled={disabled} onChange={(e) => setText(e.target.value)} onBlur={add}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } }} />
    </div>
  );
}
