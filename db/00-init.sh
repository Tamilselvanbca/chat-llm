#!/bin/bash
# Applies the schema with the embedding dimension baked in.
#
# The vector column's dimension is fixed at DDL time, but which embedding model
# is in use is a runtime choice — so the schema is a template and this script
# substitutes EMBEDDING_DIM before handing it to psql.
set -e

DIM="${EMBEDDING_DIM:-1536}"
echo "tamil: creating schema with vector(${DIM})"

sed "s/__EMBEDDING_DIM__/${DIM}/g" \
    /docker-entrypoint-initdb.d/schema.sql.template \
  | psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB"
