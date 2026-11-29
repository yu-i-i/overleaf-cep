# CREDITS

This project includes ideas and adapted code from several open-source projects.\
In most cases the original code has been modified, optimized, or extended.

## Symbol palette

The Symbol palette feature is based on the
[original Overleaf implementation](https://github.com/overleaf/web/tree/master/frontend/js/features/symbol-palette)

The original code was slightly improved, particularly in the parts related to keyboard input, new symbols were added.

Symbol recognition code is from [here](https://github.com/ayaka-notes/ayakaleaf-pro).

## LDAP authentication

LDAP authentication was inspired by [this project](https://github.com/smhaller/ldap-overleaf-sl).

The project provided the idea and part of the implementation for adding LDAP users to the user's contacts.

## Real-time track changes and comments

The Track Changes and Comments feature exists largely in the original Overleaf codebase.\
The missing parts were implemented based on [this code](https://github.com/ertuil/overleaf).

The referenced code was fixed, optimized, and extended.

## Sandboxed compiles

The Sandboxed Compiles feature was until recently largely present in the original Overleaf codebase.\
The missing parts were implemented in this project.

## Import file from external URL

The "From External URL" feature exists in the original Overleaf code.\
The missing proxy component was implemented in this project.

## Git integration

The Git integration feature includes parts of the frontend code
from [here](https://github.com/ayaka-notes/overleaf-pro/tree/feat-git-bridge)

## Git synchronization

The early version of the GitHub synchronization feature incorporated parts of the frontend code and the OAuth 2.0 backend implementation from
[this commit](https://github.com/ayaka-notes/overleaf-pro/commit/06a30fe9a0ed75e5ab40b50a8a4e94f43161cf71).

The GitLab synchronization feature is based on work by @fporrmann and incorporates substantial portions of his original code.

## Sign Up page

The Sign Up page is based on [this code](https://github.com/ayaka-notes/overleaf-pro/tree/feat-public-registeration).

## Python script runner

The Python script runner feature is the original Overleaf implementation, which
[was hidden behind a paywall](https://github.com/overleaf/overleaf/commit/b90a8500d5df763d1a9b00352928a79c7e247de7) in later releases.

## Logo tools

The collection of scripts for rebranding Overleaf is the original work of @davrot

## Reference tools

The initial versions of the Zotero integration and the Reference Picker were written by @davrot.

## Visual BibTeX editor

The Visual BibTeX editor is based on a prototype by @davrot and incorporates parts of its original code.

## Overleaf instance statistics 

Overleaf instance statistics feature is the original work of @isaac-aa.

## Project inspection 

Project Inspection with static analysis of LaTeX projects code is the original work of @hnd0hn.

## Review comments API

A small REST API for the review comments is the original work of @saveli.

# Acknowledgments

Thanks to the users of the project for valuable feedback, suggestions,
and help in identifying and fixing bugs.
