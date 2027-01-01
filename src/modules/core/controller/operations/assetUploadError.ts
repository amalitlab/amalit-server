/**
 * The typed refusal of the asset doors (`beginAssetUpload.ts` and the operations beside it), on its own so the error
 * boundary (`src/composition/api/graphql/clientErrorMappings.ts`) can name it without loading the upload path, which
 * imports the object store and its S3 client. The test setup loads the boundary before every test file, so that import
 * cost each file the graph (hadron-server#8004). `beginAssetUpload.ts` re-exports it.
 */
export class AssetUploadError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'AssetUploadError';
  }
}
