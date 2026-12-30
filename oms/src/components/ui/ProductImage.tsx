import { useEffect, useState } from 'react'

interface ProductImageProps {
  src?: string | null
  alt?: string
  className?: string
}

/** 客户未上传商品图片或图片加载失败时默认留白，避免出现裂图图标。 */
export default function ProductImage({ src, alt = '', className = '' }: ProductImageProps) {
  const cleanSrc = typeof src === 'string' ? src.trim() : ''
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [cleanSrc])

  if (!cleanSrc || failed) {
    return (
      <div
        aria-hidden="true"
        className={`bg-white ring-1 ring-border-light ${className}`.trim()}
      />
    )
  }

  return (
    <img
      src={cleanSrc}
      alt={alt}
      onError={() => setFailed(true)}
      className={`object-cover ring-1 ring-border-light ${className}`.trim()}
    />
  )
}
