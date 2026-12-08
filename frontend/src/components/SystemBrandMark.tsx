import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';

export function SystemBrandMark({
  systemName,
  imageUrl,
  size = 'md'
}: {
  systemName: string;
  imageUrl: string | null;
  size?: 'md' | 'lg';
}) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [imageUrl]);

  const boxClass =
    size === 'lg'
      ? 'h-11 w-11 rounded-xl'
      : 'h-9 w-9 rounded-lg';
  const iconClass = size === 'lg' ? 'h-6 w-6' : 'h-5 w-5';

  if (imageUrl && !imgFailed) {
    return (
      <div
        className={`flex ${boxClass} shrink-0 items-center justify-center overflow-hidden border border-slate-200/80 bg-white`}
      >
        <img
          src={imageUrl}
          alt={systemName}
          onError={() => setImgFailed(true)}
          className="h-full w-full object-contain"
        />
      </div>
    );
  }

  return (
    <div
      className={`flex ${boxClass} shrink-0 items-center justify-center bg-blue-700 text-white`}
    >
      <ShieldCheck className={iconClass} />
    </div>
  );
}
