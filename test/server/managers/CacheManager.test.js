const { expect } = require('chai')
const sinon = require('sinon')
const Path = require('path')
const { PassThrough } = require('stream')

const CacheManager = require('../../../server/managers/CacheManager')
const CoverManager = require('../../../server/managers/CoverManager')
const StorageManager = require('../../../server/storage/StorageManager')
const Database = require('../../../server/Database')
const fs = require('../../../server/libs/fsExtra')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')

describe('CacheManager', () => {
  const validItemId = '11111111-1111-4111-8111-111111111111'

  beforeEach(() => {
    CacheManager.CachePath = '/metadata/cache'
    CacheManager.CoverCachePath = '/metadata/cache/covers'
    CacheManager.ImageCachePath = '/metadata/cache/images'
    CacheManager.ItemCachePath = '/metadata/cache/items'
  })

  afterEach(() => {
    sinon.restore()
  })

  describe('handleCoverCache', () => {
    it('redirects to presigned URL on GCS cover cache hit', async () => {
      sinon.stub(StorageManager, 'isGcsEnabled').get(() => true)
      sinon.stub(StorageManager, 'resolveMetadataPaths').returns({
        gcsUri: `gcs://bucket/metadata/cache/covers/${validItemId}_400.webp`,
        localPath: `/metadata/cache/covers/${validItemId}_400.webp`,
        key: `metadata/cache/covers/${validItemId}_400.webp`
      })
      sinon.stub(StorageManager, 'pathExists').resolves(true)
      sinon.stub(StorageManager, 'getSignedUrl').resolves('https://signed.example.com/400.webp')

      const fakeRes = { redirect: sinon.spy(), type: sinon.spy(), sendStatus: sinon.spy() }
      await CacheManager.handleCoverCache(fakeRes, validItemId, { width: 400, format: 'webp' })

      expect(fakeRes.redirect.calledOnceWithExactly(302, 'https://signed.example.com/400.webp')).to.be.true
    })

    it('streams local cached cover when GCS is disabled', async () => {
      sinon.stub(StorageManager, 'isGcsEnabled').get(() => false)
      sinon.stub(fs, 'pathExists').resolves(true)

      const fakeReadStream = new PassThrough()
      sinon.stub(fs, 'createReadStream').returns(fakeReadStream)

      const fakeRes = new PassThrough()
      fakeRes.type = sinon.spy()
      fakeRes.sendStatus = sinon.spy()

      await CacheManager.handleCoverCache(fakeRes, validItemId, { width: 400, format: 'webp' })

      expect(fakeRes.type.calledOnceWithExactly('image/webp')).to.be.true
      expect(fs.createReadStream.calledOnceWithExactly(Path.join('/metadata/cache/covers', `${validItemId}_400.webp`))).to.be.true
    })

    it('uploads resized cover to GCS on cache miss when GCS is enabled', async () => {
      sinon.stub(StorageManager, 'isGcsEnabled').get(() => true)
      sinon.stub(StorageManager, 'resolveMetadataPaths').returns({
        gcsUri: `gcs://bucket/metadata/cache/covers/${validItemId}_400.webp`,
        localPath: `/metadata/cache/covers/${validItemId}_400.webp`,
        key: `metadata/cache/covers/${validItemId}_400.webp`
      })
      sinon.stub(StorageManager, 'pathExists').resolves(false)
      sinon.stub(fs, 'pathExists').resolves(false)

      Database.libraryItemModel = { getCoverPath: sinon.stub().resolves('gcs://bucket/books/cover.jpg') }
      sinon.stub(CoverManager, 'getLocalCoverPath').resolves('/metadata/items/1/cover.jpg')

      const writtenPath = `/metadata/cache/covers/${validItemId}_400.webp`
      sinon.stub(ffmpegHelpers, 'resizeImage').resolves(writtenPath)
      const cacheManagerPath = require.resolve('../../../server/managers/CacheManager')
      delete require.cache[cacheManagerPath]
      const FreshCacheManager = require('../../../server/managers/CacheManager')
      FreshCacheManager.CachePath = '/metadata/cache'
      FreshCacheManager.CoverCachePath = '/metadata/cache/covers'

      const uploadStub = sinon.stub(StorageManager, 'uploadFile').resolves()
      sinon.stub(fs, 'createReadStream').returns(new PassThrough())

      const fakeRes = new PassThrough()
      fakeRes.type = sinon.spy()
      fakeRes.sendStatus = sinon.spy()

      await FreshCacheManager.handleCoverCache(fakeRes, validItemId, { width: 400, format: 'webp' })

      expect(uploadStub.calledOnceWithExactly(writtenPath)).to.be.true
    })
  })

  describe('purgeEntityCache', () => {
    it('deletes both local and GCS cached files for the entity', async () => {
      sinon.stub(fs, 'readdir').resolves([`${validItemId}_400.webp`, 'other-id_400.webp'])
      const removeCacheStub = sinon.stub(CacheManager, 'removeCache').resolves(true)

      const mockGcsFile = { delete: sinon.stub().resolves() }
      sinon.stub(StorageManager, 'isGcsEnabled').get(() => true)
      sinon.stub(StorageManager, 'gcsProvider').get(() => ({
        getBucket: () => ({
          getFiles: sinon.stub().resolves([[mockGcsFile]])
        })
      }))
      sinon.stub(StorageManager, 'resolveMetadataPaths').returns({
        key: 'metadata/cache/covers',
        localPath: '/metadata/cache/covers',
        gcsUri: 'gcs://bucket/metadata/cache/covers'
      })

      await CacheManager.purgeCoverCache(validItemId)

      expect(removeCacheStub.calledOnceWithExactly(Path.join('/metadata/cache/covers', `${validItemId}_400.webp`))).to.be.true
      expect(mockGcsFile.delete.calledOnceWithExactly({ ignoreNotFound: true })).to.be.true
    })
  })
})
