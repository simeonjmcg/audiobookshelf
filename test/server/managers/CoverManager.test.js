const { expect } = require('chai')
const sinon = require('sinon')

const CoverManager = require('../../../server/managers/CoverManager')
const CacheManager = require('../../../server/managers/CacheManager')
const StorageManager = require('../../../server/storage/StorageManager')

describe('CoverManager', () => {
  let originalServerSettings
  let originalMetadataPath

  beforeEach(() => {
    originalServerSettings = global.ServerSettings
    originalMetadataPath = global.MetadataPath
    global.ServerSettings = { storeCoverWithItem: false }
    global.MetadataPath = '/metadata'
  })

  afterEach(() => {
    global.ServerSettings = originalServerSettings
    global.MetadataPath = originalMetadataPath
    sinon.restore()
  })

  describe('getLocalCoverPath', () => {
    it('returns null when coverPath is empty', async () => {
      expect(await CoverManager.getLocalCoverPath('item-1', null)).to.be.null
    })

    it('delegates to StorageManager.ensureLocalFile', async () => {
      const stub = sinon.stub(StorageManager, 'ensureLocalFile').resolves('/metadata/items/item-1/cover.jpg')
      const res = await CoverManager.getLocalCoverPath('item-1', 'gcs://bucket/books/cover.jpg')
      expect(res).to.equal('/metadata/items/item-1/cover.jpg')
      expect(stub.calledOnce).to.be.true
      expect(stub.firstCall.args[0]).to.equal('gcs://bucket/books/cover.jpg')
    })
  })

  describe('persistExtractedCover', () => {
    it('uploads to finalCoverPath when storeCoverWithItem is true', async () => {
      global.ServerSettings.storeCoverWithItem = true
      const uploadStub = sinon.stub(StorageManager, 'uploadFile').resolves()
      const purgeStub = sinon.stub(CacheManager, 'purgeCoverCache').resolves()

      const result = await CoverManager.persistExtractedCover(
        '/metadata/items/item-1/cover.jpg',
        'gcs://bucket/books/item-1/cover.jpg',
        'item-1',
        'gcs://bucket/books/item-1'
      )

      expect(uploadStub.calledOnceWithExactly('/metadata/items/item-1/cover.jpg', 'gcs://bucket/books/item-1/cover.jpg')).to.be.true
      expect(purgeStub.calledOnceWithExactly('item-1')).to.be.true
      expect(result).to.equal('gcs://bucket/books/item-1/cover.jpg')
    })

    it('falls back to localCoverPath if uploadFile throws', async () => {
      global.ServerSettings.storeCoverWithItem = true
      sinon.stub(StorageManager, 'uploadFile').rejects(new Error('upload failed'))
      sinon.stub(CacheManager, 'purgeCoverCache').resolves()

      const result = await CoverManager.persistExtractedCover(
        '/metadata/items/item-1/cover.jpg',
        'gcs://bucket/books/item-1/cover.jpg',
        'item-1',
        'gcs://bucket/books/item-1'
      )

      expect(result).to.equal('/metadata/items/item-1/cover.jpg')
    })

    it('calls uploadFile with localCoverPath when storeCoverWithItem is false', async () => {
      global.ServerSettings.storeCoverWithItem = false
      const uploadStub = sinon.stub(StorageManager, 'uploadFile').resolves()
      const purgeStub = sinon.stub(CacheManager, 'purgeCoverCache').resolves()

      const result = await CoverManager.persistExtractedCover(
        '/metadata/items/item-1/cover.jpg',
        '/metadata/items/item-1/cover.jpg',
        'item-1',
        'gcs://bucket/books/item-1'
      )

      expect(uploadStub.calledOnceWithExactly('/metadata/items/item-1/cover.jpg', '/metadata/items/item-1/cover.jpg')).to.be.true
      expect(purgeStub.calledOnceWithExactly('item-1')).to.be.true
      expect(result).to.equal('/metadata/items/item-1/cover.jpg')
    })
  })
})
