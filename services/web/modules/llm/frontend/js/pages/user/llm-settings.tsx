import { renderInReactLayout } from '@/react'
import '@/utils/meta'
import '@/utils/webpack-public-path'
import '@/infrastructure/error-reporter'
import '@/i18n'
import LLMConfigurationPage from '../../components/llm-configuration-page'

renderInReactLayout('llm-settings-root', () => <LLMConfigurationPage personal />)
