const Path = require('path')
const Logger = require('../../Logger')
const StreamZip = require('../../libs/nodeStreamZip')
const parseOpfMetadata = require('./parseOpfMetadata')
const { xmlToJSON } = require('../index')

/**
 * Download a GCS epub to a local temp file and return the local path.
 * Returns null if the path is not a GCS path (caller should use the original path).
 * Caller is responsible for deleting the temp file when done.
 *
 * @param {string} epubPath
 * @returns {Promise<string|null>} local temp path, or null if not GCS
 */
async function downloadGcsEpubToTemp(epubPath) {
  if (!epubPath || (!epubPath.startsWith('gcs://') && !epubPath.startsWith('gs://'))) return null

  const fs = require('../../libs/fsExtra')
  const StorageManager = require('../../storage/StorageManager')
  const os = require('os')

  const tmpDir = global.MetadataPath ? Path.join(global.MetadataPath, 'tmp') : os.tmpdir()
  await fs.ensureDir(tmpDir)

  const basename = Path.basename(epubPath.replace(/^gcs?:\/\/[^/]+\//, ''))
  const tmpPath = Path.join(tmpDir, `epub-${Date.now()}-${basename}`)

  try {
    const readStream = StorageManager.createReadStream(epubPath)
    await new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(tmpPath)
      readStream.on('error', reject)
      writeStream.on('error', reject)
      writeStream.on('finish', resolve)
      readStream.pipe(writeStream)
    })
    return tmpPath
  } catch (err) {
    Logger.error(`[parseEpubMetadata] Failed to download GCS epub to temp "${tmpPath}"`, err)
    await fs.remove(tmpPath).catch(() => {})
    return null
  }
}

/**
 * Extract file from epub and return string content
 *
 * @param {string} epubPath
 * @param {string} filepath
 * @returns {Promise<string>}
 */
async function extractFileFromEpub(epubPath, filepath) {
  const fs = require('../../libs/fsExtra')
  const tmpPath = await downloadGcsEpubToTemp(epubPath)
  const localPath = tmpPath || epubPath
  const zip = new StreamZip.async({ file: localPath })
  const data = await zip.entryData(filepath).catch((error) => {
    Logger.error(`[parseEpubMetadata] Failed to extract ${filepath} from epub at "${epubPath}"`, error)
  })
  const filedata = data?.toString('utf8')
  await zip.close().catch((error) => {
    Logger.error(`[parseEpubMetadata] Failed to close zip`, error)
  })
  if (tmpPath) await fs.remove(tmpPath).catch(() => {})

  return filedata
}

/**
 * Extract file from an already-local epub path (no GCS handling).
 *
 * @param {string} localPath
 * @param {string} filepath
 * @returns {Promise<string|undefined>}
 */
async function extractFileFromEpubLocal(localPath, filepath) {
  const zip = new StreamZip.async({ file: localPath })
  const data = await zip.entryData(filepath).catch((error) => {
    Logger.error(`[parseEpubMetadata] Failed to extract ${filepath} from epub at "${localPath}"`, error)
  })
  const filedata = data?.toString('utf8')
  await zip.close().catch((error) => {
    Logger.error(`[parseEpubMetadata] Failed to close zip`, error)
  })
  return filedata
}

/**
 * Extract an XML file from epub and return JSON
 *
 * @param {string} epubPath
 * @param {string} xmlFilepath
 * @returns {Promise<Object>}
 */
async function extractXmlToJson(epubPath, xmlFilepath) {
  const filedata = await extractFileFromEpub(epubPath, xmlFilepath)
  if (!filedata) return null
  return xmlToJSON(filedata)
}

/**
 * Extract cover image from epub return true if success
 *
 * @param {string} epubPath
 * @param {string} epubImageFilepath
 * @param {string} outputCoverPath
 * @returns {Promise<boolean>}
 */
async function extractCoverImage(epubPath, epubImageFilepath, outputCoverPath) {
  const fs = require('../../libs/fsExtra')
  const tmpPath = await downloadGcsEpubToTemp(epubPath)
  const localPath = tmpPath || epubPath
  const zip = new StreamZip.async({ file: localPath })

  const success = await zip
    .extract(epubImageFilepath, outputCoverPath)
    .then(() => true)
    .catch((error) => {
      Logger.error(`[parseEpubMetadata] Failed to extract image ${epubImageFilepath} from epub at "${epubPath}"`, error)
      return false
    })

  await zip.close().catch((error) => {
    Logger.error(`[parseEpubMetadata] Failed to close zip`, error)
  })
  if (tmpPath) await fs.remove(tmpPath).catch(() => {})

  return success
}
module.exports.extractCoverImage = extractCoverImage

/**
 * Parse metadata from epub
 *
 * @param {import('../../models/Book').EBookFileObject} ebookFile
 * @returns {Promise<import('./parseEbookMetadata').EBookFileScanData>}
 */
async function parse(ebookFile) {
  const fs = require('../../libs/fsExtra')
  const epubPath = ebookFile.metadata.path
  Logger.debug(`Parsing metadata from epub at "${epubPath}"`)

  // For GCS paths, download once and reuse for all zip operations in this function
  const tmpPath = await downloadGcsEpubToTemp(epubPath)
  const localPath = tmpPath || epubPath

  try {
    // Entrypoint of the epub that contains the filepath to the package document (opf file)
    const containerFiledata = await extractFileFromEpubLocal(localPath, 'META-INF/container.xml')
    if (!containerFiledata) return null
    const containerJson = xmlToJSON(containerFiledata)
    if (!containerJson) return null

    // Get package document opf filepath from container.xml
    const packageDocPath = containerJson.container?.rootfiles?.[0]?.rootfile?.[0]?.$?.['full-path']
    if (!packageDocPath) {
      Logger.error(`Failed to get package doc path in Container.xml`, JSON.stringify(containerJson, null, 2))
      return null
    }

    // Extract package document to JSON
    const packageFiledata = await extractFileFromEpubLocal(localPath, packageDocPath)
    if (!packageFiledata) return null
    const packageJson = xmlToJSON(packageFiledata)
    if (!packageJson) return null

    // Parse metadata from package document opf file
    const opfMetadata = parseOpfMetadata.parseOpfMetadataJson(structuredClone(packageJson))
    if (!opfMetadata) {
      Logger.error(`Unable to parse metadata in package doc with json`, JSON.stringify(packageJson, null, 2))
      return null
    }

    const payload = {
      path: epubPath,
      ebookFormat: 'epub',
      metadata: opfMetadata
    }

    // Attempt to find filepath to cover image:
    // Metadata may include <meta name="cover" content="id"/> where content is the id of the cover image in the manifest
    //  Otherwise find image in the manifest with cover-image property set
    //  As a fallback the first image in the manifest is used as the cover image
    let packageMetadata = packageJson.package?.metadata
    if (Array.isArray(packageMetadata)) {
      packageMetadata = packageMetadata[0]
    }
    const metaCoverId = packageMetadata?.meta?.find?.((meta) => meta.$?.name === 'cover')?.$?.content

    let manifestFirstImage = null
    if (metaCoverId) {
      manifestFirstImage = packageJson.package?.manifest?.[0]?.item?.find((item) => item.$?.id === metaCoverId)
    }
    if (!manifestFirstImage) {
      manifestFirstImage = packageJson.package?.manifest?.[0]?.item?.find((item) => item.$?.['properties']?.split(' ')?.includes('cover-image'))
    }
    if (!manifestFirstImage) {
      manifestFirstImage = packageJson.package?.manifest?.[0]?.item?.find((item) => item.$?.['media-type']?.startsWith('image/'))
    }

    let coverImagePath = manifestFirstImage?.$?.href
    if (coverImagePath) {
      const packageDirname = Path.dirname(packageDocPath)
      payload.ebookCoverPath = Path.posix.join(packageDirname, coverImagePath)
    } else {
      Logger.warn(`Cover image not found in manifest for epub at "${epubPath}"`)
    }

    return payload
  } finally {
    if (tmpPath) await fs.remove(tmpPath).catch(() => {})
  }
}
module.exports.parse = parse
